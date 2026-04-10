const express = require('express');
const app = express();
app.use(express.json());

const BLOCKED_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MUTABLE_STANDARD_FIELDS = new Set(['email']);
const MAX_PROFILE_UPDATE_DEPTH = 64;
const AUTHENTICATED_USER_ID = process.env.AUTHENTICATED_USER_ID || '2';

// Mock Veritabanı
const users = {
    "1": { id: "1", username: "admin_alice", role: "admin", email: "alice@company.com" },
    "2": { id: "2", username: "user_bob", role: "user", email: "bob@company.com" },
    "3": { id: "3", username: "test_user", role: "user", email: "test@company.com" }
};

// Shared root keys are treated as system-managed fields. Everything else is custom profile data.
const STANDARD_USER_FIELDS = getSharedUserFields(users);

// Middleware: Sisteme giriş yapmış kullanıcıyı simüle eder
const authenticate = (req, res, next) => {
    const currentUser = users[AUTHENTICATED_USER_ID];

    if (!currentUser) {
        return res.status(401).json({ error: "Authentication failed" });
    }

    req.user = { id: currentUser.id, role: currentUser.role };
    next();
};

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function getSharedUserFields(userStore) {
    const allUsers = Object.values(userStore);

    if (allUsers.length === 0) {
        return new Set();
    }

    const sharedFields = new Set(Object.keys(allUsers[0]));

    for (const user of allUsers.slice(1)) {
        for (const key of Array.from(sharedFields)) {
            if (!Object.prototype.hasOwnProperty.call(user, key)) {
                sharedFields.delete(key);
            }
        }
    }

    sharedFields.delete('profile');
    return sharedFields;
}

function addCustomProfileFields(target, source) {
    for (const key of Object.keys(source)) {
        if (BLOCKED_MERGE_KEYS.has(key)) {
            throw new Error(`Invalid key in payload: ${key}`);
        }

        if (STANDARD_USER_FIELDS.has(key)) {
            throw new Error(`Field \"${key}\" cannot be updated via this endpoint.`);
        }

        target[key] = source[key];
    }
}

function buildProfileUpdate(payload) {
    if (!isPlainObject(payload)) {
        throw new Error('Profile update payload must be a JSON object.');
    }

    const standardUpdate = {};
    const customProfileUpdate = {};

    for (const key of Object.keys(payload)) {
        if (BLOCKED_MERGE_KEYS.has(key)) {
            throw new Error(`Invalid key in payload: ${key}`);
        }

        if (key === 'profile') {
            if (!isPlainObject(payload[key])) {
                throw new Error('Field "profile" must be a JSON object.');
            }

            addCustomProfileFields(customProfileUpdate, payload[key]);
            continue;
        }

        if (STANDARD_USER_FIELDS.has(key)) {
            if (!MUTABLE_STANDARD_FIELDS.has(key)) {
                throw new Error(`Field \"${key}\" cannot be updated via this endpoint.`);
            }

            standardUpdate[key] = payload[key];
            continue;
        }

        customProfileUpdate[key] = payload[key];
    }

    return { standardUpdate, customProfileUpdate };
}

// Validate blocked keys and depth first, then replay the planned writes.
function createMergePlan(target, source) {
    if (!isPlainObject(source)) {
        throw new Error('Profile update payload must be a JSON object.');
    }

    const plan = [];
    const stack = [{ type: 'mergeObject', target, source, depth: 1 }];

    while (stack.length > 0) {
        const frame = stack.pop();

        if (frame.depth > MAX_PROFILE_UPDATE_DEPTH) {
            throw new Error(`Profile update payload exceeds maximum depth of ${MAX_PROFILE_UPDATE_DEPTH}.`);
        }

        if (frame.type === 'validateArray') {
            for (const entry of frame.source) {
                if (Array.isArray(entry)) {
                    stack.push({ type: 'validateArray', source: entry, depth: frame.depth + 1 });
                    continue;
                }

                if (isPlainObject(entry)) {
                    stack.push({ type: 'validateObject', source: entry, depth: frame.depth + 1 });
                }
            }

            continue;
        }

        for (const key of Object.keys(frame.source)) {
            if (BLOCKED_MERGE_KEYS.has(key)) {
                throw new Error(`Invalid key in payload: ${key}`);
            }

            const sourceValue = frame.source[key];

            if (Array.isArray(sourceValue)) {
                if (frame.type === 'mergeObject') {
                    plan.push({ target: frame.target, key, value: sourceValue });
                }

                stack.push({ type: 'validateArray', source: sourceValue, depth: frame.depth + 1 });
                continue;
            }

            if (isPlainObject(sourceValue)) {
                if (frame.type === 'validateObject') {
                    stack.push({ type: 'validateObject', source: sourceValue, depth: frame.depth + 1 });
                    continue;
                }

                const targetValue = Object.prototype.hasOwnProperty.call(frame.target, key) ? frame.target[key] : undefined;
                const nextTarget = isPlainObject(targetValue) ? targetValue : {};

                if (!isPlainObject(targetValue)) {
                    plan.push({ target: frame.target, key, value: nextTarget });
                }

                stack.push({ type: 'mergeObject', target: nextTarget, source: sourceValue, depth: frame.depth + 1 });
                continue;
            }

            if (frame.type === 'mergeObject') {
                plan.push({ target: frame.target, key, value: sourceValue });
            }
        }
    }

    return plan;
}

function applyMergePlan(plan) {
    for (const step of plan) {
        step.target[step.key] = step.value;
    }
}

function collectLegacyProfileUpdate(user) {
    const legacyProfileUpdate = {};
    const keysToDelete = [];

    for (const key of Object.keys(user)) {
        if (key === 'profile' || STANDARD_USER_FIELDS.has(key)) {
            continue;
        }

        keysToDelete.push(key);

        if (BLOCKED_MERGE_KEYS.has(key)) {
            continue;
        }

        legacyProfileUpdate[key] = user[key];
    }

    return { legacyProfileUpdate, keysToDelete };
}

function serializeUser(user) {
    const responseUser = {};

    for (const key of Object.keys(user)) {
        if (key === 'profile') {
            continue;
        }

        responseUser[key] = user[key];
    }

    if (!isPlainObject(user.profile)) {
        return responseUser;
    }

    for (const key of Object.keys(user.profile)) {
        if (!Object.prototype.hasOwnProperty.call(responseUser, key)) {
            responseUser[key] = user.profile[key];
        }
    }

    return responseUser;
}

// Endpoint: Kullanıcı Profili Güncelleme
app.put('/api/users/:id/profile', authenticate, (req, res) => {
    const targetUserId = req.params.id;
    const targetUser = users[targetUserId];

    if (!targetUser) {
        return res.status(404).json({ error: "User not found" });
    }

    if (req.user.role !== 'admin' && req.user.id !== targetUserId) {
        return res.status(403).json({ error: "You can only update your own profile unless you are an admin." });
    }

    try {
        const { standardUpdate, customProfileUpdate } = buildProfileUpdate(req.body);
        const { legacyProfileUpdate, keysToDelete } = collectLegacyProfileUpdate(targetUser);
        const mergePlan = [];
        const needsProfileUpdate = Object.keys(legacyProfileUpdate).length > 0 || Object.keys(customProfileUpdate).length > 0;

        if (Object.keys(standardUpdate).length > 0) {
            mergePlan.push(...createMergePlan(targetUser, standardUpdate));
        }

        if (needsProfileUpdate) {
            const profileTarget = isPlainObject(targetUser.profile) ? targetUser.profile : {};

            if (profileTarget !== targetUser.profile) {
                mergePlan.push({ target: targetUser, key: 'profile', value: profileTarget });
            }

            if (Object.keys(legacyProfileUpdate).length > 0) {
                mergePlan.push(...createMergePlan(profileTarget, legacyProfileUpdate));
            }

            if (Object.keys(customProfileUpdate).length > 0) {
                mergePlan.push(...createMergePlan(profileTarget, customProfileUpdate));
            }
        }

        applyMergePlan(mergePlan);

        for (const key of keysToDelete) {
            delete targetUser[key];
        }
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }

    res.json({ message: "Profile updated successfully", user: serializeUser(targetUser) });
});

// Endpoint: Sadece Adminlerin Görebildiği Panel
app.get('/api/admin/dashboard', authenticate, (req, res) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ error: "Access denied. Admins only." });
    }
    res.json({ message: "Welcome to the secret admin dashboard." });
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
