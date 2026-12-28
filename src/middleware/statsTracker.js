const MAX_CLIENTS = 10000;
const stats = new Map();

export const statsTracker = (req, res, next) => {
    const clientId = req.ip;

    res.on("finish", () => {
        let clientStats;
        if (stats.has(clientId)) {
            clientStats = stats.get(clientId);
            // Refresh insertion order for true LRU eviction.
            stats.delete(clientId);
            stats.set(clientId, clientStats);
        } else {
            if (stats.size >= MAX_CLIENTS) {
                const oldestKey = stats.keys().next().value;
                stats.delete(oldestKey);
            }
            clientStats = { total: 0, allowed: 0, blocked: 0, errors: 0 };
            stats.set(clientId, clientStats);
        }
        clientStats.total++;

        if (res.statusCode === 429) clientStats.blocked++;
        else if (res.statusCode >= 400) clientStats.errors++;
        else clientStats.allowed++;
    });
    next();
};

export const getStats = () => {
    return Object.fromEntries(stats);
};