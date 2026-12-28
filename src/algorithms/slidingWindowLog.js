import { randomUUID } from "node:crypto";
import redis from "../config/redisClient.js";

const script = `
    local now = tonumber(ARGV[1])
    local windowSize = tonumber(ARGV[2])
    local limit = tonumber(ARGV[3])
    local member = ARGV[4]
    local windowStart = now - windowSize

    redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", windowStart)

    local count = redis.call("ZCARD", KEYS[1])

    if count < limit then
        redis.call("ZADD", KEYS[1], now, member)
        redis.call("EXPIRE", KEYS[1], math.max(1, math.ceil(windowSize)))
        return 1
    end

    return 0
`;

export const isAllowed = async (clientId, limit, windowSize) => {
  try {
    const key = `ratelimit:slidingWindowLog:${clientId}`;
    const now = Date.now() / 1000;
    const member = `${now}:${randomUUID()}`;

    const result = await redis.eval(script, 1, key, now, windowSize, limit, member);

    return result === 1;

  } catch (err) {
    console.error("SlidingWindowLog rate limiter error:", err.message);
    return true;
  }
};