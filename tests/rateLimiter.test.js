import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import redis from "../src/config/redisClient.js";
import { rateLimiter } from "../src/middleware/rateLimiter.js";
import { getStats, statsTracker } from "../src/middleware/statsTracker.js";
import { logger } from "../src/middleware/logger.js";
import { isAllowed as fixedWindow } from "../src/algorithms/fixedWindowCounter.js";
import { isAllowed as slidingLog } from "../src/algorithms/slidingWindowLog.js";
import { isAllowed as slidingCounter } from "../src/algorithms/slidingWindowCounter.js";
import { isAllowed as tokenBucket } from "../src/algorithms/tokenBucket.js";
import { isAllowed as leakyBucket } from "../src/algorithms/leakyBucket.js";

// Prevent background reconnect timers during unit tests.
redis.disconnect();

const originalEval = redis.eval.bind(redis);
const originalOverride = process.env.ALLOW_ALGO_OVERRIDE;

afterEach(() => {
    redis.eval = originalEval;
    if (originalOverride === undefined) {
        delete process.env.ALLOW_ALGO_OVERRIDE;
    } else {
        process.env.ALLOW_ALGO_OVERRIDE = originalOverride;
    }
});

after(() => {
    redis.disconnect();
    logger.close();
});

function createMockRes() {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.body = null;
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (payload) => {
        res.body = payload;
        return res;
    };
    return res;
}

describe("rateLimiter middleware", () => {
    it("matches ROUTE_ALGO_MAP using baseUrl + path when mounted under /api", async () => {
        const keysSeen = [];
        redis.eval = async (_script, _numKeys, key) => {
            keysSeen.push(key);
            return 1;
        };

        const nextCalls = [];
        await rateLimiter(
            { ip: "1.2.3.4", baseUrl: "/api", path: "/users", query: {} },
            createMockRes(),
            () => nextCalls.push("users")
        );
        await rateLimiter(
            { ip: "1.2.3.4", baseUrl: "/api", path: "/posts", query: {} },
            createMockRes(),
            () => nextCalls.push("posts")
        );

        assert.deepEqual(nextCalls, ["users", "posts"]);
        assert.equal(keysSeen[0], "ratelimit:fixedWindow:1.2.3.4");
        assert.equal(keysSeen[1], "ratelimit:tokenBucket:1.2.3.4");
    });

    it("honors ?algo= by default and ignores it when ALLOW_ALGO_OVERRIDE=false", async () => {
        const keysSeen = [];
        redis.eval = async (_script, _numKeys, key) => {
            keysSeen.push(key);
            return 1;
        };

        await rateLimiter(
            { ip: "1.2.3.5", baseUrl: "/api", path: "/users", query: { algo: "leakyBucket" } },
            createMockRes(),
            () => {}
        );
        assert.equal(keysSeen[0], "ratelimit:leakyBucket:1.2.3.5");

        process.env.ALLOW_ALGO_OVERRIDE = "false";
        await rateLimiter(
            { ip: "1.2.3.5", baseUrl: "/api", path: "/users", query: { algo: "leakyBucket" } },
            createMockRes(),
            () => {}
        );
        assert.equal(keysSeen[1], "ratelimit:fixedWindow:1.2.3.5");
    });

    it("returns 429 when algorithm denies request and 400 for unknown algorithm", async () => {
        redis.eval = async () => 0;

        const blockedRes = createMockRes();
        let nextCalled = false;
        await rateLimiter(
            { ip: "1.2.3.6", baseUrl: "/api", path: "/posts", query: {} },
            blockedRes,
            () => { nextCalled = true; }
        );
        assert.equal(nextCalled, false);
        assert.equal(blockedRes.statusCode, 429);

        const badAlgoRes = createMockRes();
        await rateLimiter(
            { ip: "1.2.3.6", baseUrl: "/api", path: "/posts", query: { algo: "nope" } },
            badAlgoRes,
            () => { nextCalled = true; }
        );
        assert.equal(badAlgoRes.statusCode, 400);
    });

    it("normalizes trailing slashes and ignores non-string ?algo= arrays", async () => {
        const keysSeen = [];
        redis.eval = async (_script, _numKeys, key) => {
            keysSeen.push(key);
            return 1;
        };

        await rateLimiter(
            { ip: "1.2.3.8", baseUrl: "/api", path: "/users/", query: {} },
            createMockRes(),
            () => {}
        );
        await rateLimiter(
            {
                ip: "1.2.3.8",
                baseUrl: "/api",
                path: "/users",
                query: { algo: ["fixedWindow", "tokenBucket"] },
            },
            createMockRes(),
            () => {}
        );

        assert.equal(keysSeen[0], "ratelimit:fixedWindow:1.2.3.8");
        assert.equal(keysSeen[1], "ratelimit:fixedWindow:1.2.3.8");
    });

    it("fails open when Redis throws", async () => {
        redis.eval = async () => {
            throw new Error("Redis down");
        };

        let nextCalled = false;
        await rateLimiter(
            { ip: "1.2.3.7", baseUrl: "/api", path: "/posts", query: {} },
            createMockRes(),
            () => { nextCalled = true; }
        );
        assert.equal(nextCalled, true);
    });
});

describe("algorithm Lua script guarantees", () => {
    it("slidingWindowLog sends unique members and integer ceil TTL", async () => {
        const calls = [];
        redis.eval = async (script, numKeys, key, now, windowSize, limit, member) => {
            calls.push({ script, numKeys, key, now, windowSize, limit, member });
            return 1;
        };

        const allowed1 = await slidingLog("clientA", 5, 10);
        const allowed2 = await slidingLog("clientA", 5, 10);

        assert.equal(allowed1, true);
        assert.equal(allowed2, true);
        assert.notEqual(calls[0].member, calls[1].member);
        assert.match(calls[0].script, /ZREMRANGEBYSCORE.*"-inf"/);
        assert.match(calls[0].script, /math\.ceil\(windowSize\)/);
    });

    it("fixedWindowCounter restores EXPIRE when TTL is -1", async () => {
        let capturedScript = "";
        redis.eval = async (script) => {
            capturedScript = script;
            return 1;
        };

        assert.equal(await fixedWindow("clientB", 10, 10), true);
        assert.match(capturedScript, /redis\.call\("TTL", KEYS\[1\]\) == -1/);
    });

    it("slidingWindowCounter uses integer ceil TTL", async () => {
        let capturedScript = "";
        redis.eval = async (script) => {
            capturedScript = script;
            return 1;
        };

        assert.equal(await slidingCounter("clientC", 10, 10), true);
        assert.match(capturedScript, /math\.ceil\(windowSize \* 2\)/);
    });

    it("tokenBucket and leakyBucket clamp negative elapsed time", async () => {
        const scripts = [];
        redis.eval = async (script) => {
            scripts.push(script);
            return 1;
        };

        assert.equal(await tokenBucket("clientD", 5, 1), true);
        assert.equal(await leakyBucket("clientD", 5, 1), true);
        assert.match(scripts[0], /math\.max\(0, now - lastRefillTime\)/);
        assert.match(scripts[0], /lastRefillTime = math\.max\(lastRefillTime, now\)/);
        assert.match(scripts[1], /math\.max\(0, now - lastLeakTime\)/);
        assert.match(scripts[1], /lastLeakTime = math\.max\(lastLeakTime, now\)/);
    });
});

describe("statsTracker middleware", () => {
    it("separates allowed, blocked (429), and errors (400/5xx)", () => {
        const ip = "10.0.0.1";
        for (const statusCode of [200, 429, 400, 502]) {
            const res = createMockRes();
            res.statusCode = statusCode;
            statsTracker({ ip }, res, () => {});
            res.emit("finish");
        }

        assert.deepEqual(getStats()[ip], {
            total: 4,
            allowed: 1,
            blocked: 1,
            errors: 2,
        });
    });
});

describe("logger blocked.log filter", () => {
    it("only allows warn level in blocked.log transport", () => {
        const blockedTransport = logger.transports.find(
            (t) => t.filename === "blocked.log"
        );
        assert.ok(blockedTransport, "blocked.log transport should exist");

        const warnResult = blockedTransport.format.transform({
            level: "warn",
            message: "Request Blocked",
        });
        const errorResult = blockedTransport.format.transform({
            level: "error",
            message: "Server Error",
        });

        assert.ok(warnResult);
        assert.equal(errorResult, false);
    });
});
