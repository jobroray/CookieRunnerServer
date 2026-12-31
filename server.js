require('dotenv').config();
BigInt.prototype.toJSON = function() {
    return this.toString();
};
const express = require('express');
const cors = require('cors');

const { Client, Environment } = require('square/legacy');
const moment = require('moment-timezone');
const app = express();
app.use(cors());
app.use(express.json());

const token = process.env.SQUARE_ACCESS_TOKEN;
console.log("=== SQUARE TOKEN DIAGNOSTICS ===");
console.log("1. Token actually exists inside Render?", !!token);
if (token) {
    console.log("2. Token character count:", token.length);
    console.log("3. Starts with EAAA?", token.startsWith("EAAA"));
    console.log("4. Has accidental quotes?", token.includes('"') || token.includes("'"));
    console.log("5. Has accidental spaces?", token.includes(' '));
}
console.log("================================");

const squareClient = new Client({
    bearerAuthCredentials: {
        accessToken: process.env.SQUARE_ACCESS_TOKEN
    },
    environment: process.env.SQUARE_ENVIRONMENT === 'sandbox' ? Environment.Sandbox : Environment.Production,
});

// ==========================================
// SCHEDULING HELPERS
// ==========================================
const LOCATION_TIMEZONE = 'America/Chicago';
const MIN_PREP_TIME_MINUTES = 35;
const MAX_ORDERS_PER_WINDOW = 2;
const SLOT_INTERVAL_MINUTES = 15;

// ==========================================
// HARDCODED COOKIE LIST & UPSTASH REDIS BAKE BOARD
// ==========================================
const HARDCODED_COOKIES = [
    { id: 'gimme-smore', name: "Gimme S’more" },
    { id: 'krisp-krinkle', name: 'Krisp Krinkle' },
    { id: 'chocolot', name: 'ChocoLot' },
    { id: 'nococojo', name: 'NoCocoJo' },
    { id: 'pb-and-k', name: 'PB & K' },
    { id: 'snookerdiddle', name: 'Snookerdiddle' },
    { id: 'the-mac', name: 'The Mac' },
    { id: 'the-saint', name: 'The Saint' },
    { id: 'youre-the-birthday', name: "You’re the Birthday" }
];

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const BAKE_BOARD_KEY = 'cookie_runner_bake_board';

// Fallback in-memory state if Upstash env vars are not configured
let memoryBoardState = {
    cookieBakeStatus: {},
    extraCookies: []
};

async function loadBoardState() {
    if (UPSTASH_URL && UPSTASH_TOKEN) {
        try {
            const response = await fetch(UPSTASH_URL, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${UPSTASH_TOKEN}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(['GET', BAKE_BOARD_KEY])
            });

            const data = await response.json();
            if (data && data.result) {
                const parsed = JSON.parse(data.result);
                memoryBoardState = {
                    cookieBakeStatus: parsed.cookieBakeStatus || {},
                    extraCookies: Array.isArray(parsed.extraCookies) ? parsed.extraCookies : []
                };
            }
        } catch (err) {
            console.warn('⚠️ Could not load bake board from Upstash:', err.message);
        }
    }

    // Automatically move finished oven batches to On Hand
    const nowMs = Date.now();
    let changed = false;

    Object.keys(memoryBoardState.cookieBakeStatus || {}).forEach(id => {
        const entry = memoryBoardState.cookieBakeStatus[id];
        if (entry?.readyAt && new Date(entry.readyAt).getTime() <= nowMs) {
            if ((entry.inOven || 0) > 0) {
                entry.onHand = (entry.onHand || 0) + entry.inOven;
                entry.inOven = 0;
            }
            entry.readyAt = null;
            changed = true;
        }
    });

    if (changed) {
        await saveBoardState(memoryBoardState);
    }

    return memoryBoardState;
}

async function saveBoardState(state) {
    memoryBoardState = state;

    if (!UPSTASH_URL || !UPSTASH_TOKEN) {
        return;
    }

    try {
        await fetch(UPSTASH_URL, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${UPSTASH_TOKEN}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(['SET', BAKE_BOARD_KEY, JSON.stringify(state)])
        });
    } catch (err) {
        console.error('❌ Could not save bake board to Upstash:', err.message);
    }
}

let cachedSquareExtras = [];
let squareExtrasCacheTime = 0;
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

function normalizeName(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function getSquareCatalogExtras() {
    const nowMs = Date.now();
    if (cachedSquareExtras.length > 0 && (nowMs - squareExtrasCacheTime) < CATALOG_CACHE_TTL_MS) {
        return cachedSquareExtras;
    }

    try {
        const { result } = await squareClient.catalogApi.searchCatalogObjects({
            objectTypes: ['ITEM']
        });

        const hardcodedSet = new Set(HARDCODED_COOKIES.map(c => normalizeName(c.name)));
        const seenNames = new Set();
        const extras = [];

        (result.objects || []).forEach(obj => {
            if (obj.type !== 'ITEM' || !obj.itemData?.name) return;
            const cleanName = obj.itemData.name.trim();
            const norm = normalizeName(cleanName);
            if (!norm || hardcodedSet.has(norm) || seenNames.has(norm)) return;
            seenNames.add(norm);
            extras.push({ id: obj.id, name: cleanName });
        });

        extras.sort((a, b) => a.name.localeCompare(b.name));
        cachedSquareExtras = extras;
        squareExtrasCacheTime = nowMs;
    } catch (err) {
        console.warn('⚠️ Could not fetch Square catalog extras:', err.message);
    }

    return cachedSquareExtras;
}

function mergeCookiesFromState(state) {
    const combined = [...HARDCODED_COOKIES, ...(state.extraCookies || [])];
    return combined.map(item => {
        const saved = (state.cookieBakeStatus || {})[item.id] || {};
        return {
            id: item.id,
            name: item.name,
            onHand: saved.onHand || 0,
            inOven: saved.inOven || 0,
            readyAt: saved.readyAt || null
        };
    });
}

// Helper 1: Exact Rolling 15-Minute Checker
function canBookSlot(candidateTime, orderTimestamps, maxOrdersPerWindow = MAX_ORDERS_PER_WINDOW) {
    const t = candidateTime.valueOf();
    const windowMs = 15 * 60 * 1000;

    const nearby = orderTimestamps.filter(ts => Math.abs(ts - t) <= windowMs);
    if (nearby.length < maxOrdersPerWindow) return true;

    const anchors = [t - windowMs, t, ...nearby.filter(ts => ts <= t)];
    for (const start of anchors) {
        const end = start + windowMs;
        if (t >= start && t <= end) {
            const countInWindow = nearby.filter(ts => ts >= start && ts <= end).length;
            if (countInWindow >= maxOrdersPerWindow) {
                return false;
            }
        }
    }
    return true;
}

// Helper 2: Two-Pass Shared Timeline Builder (Active/OPEN orders only)
async function buildSharedTimeline(
    squareClient,
    locationId,
    businessHours,
    locationTimezone = LOCATION_TIMEZONE,
    minPrepTimeMinutes = MIN_PREP_TIME_MINUTES,
    maxOrdersPerWindow = MAX_ORDERS_PER_WINDOW
) {
    const futureDate = moment().add(7, 'days').toDate();
    const ordersResult = await squareClient.ordersApi.searchOrders({
        locationIds: [locationId],
        query: {
            filter: {
                stateFilter: { states: ['OPEN'] },
                dateTimeFilter: {
                    createdAt: {
                        startAt: moment().subtract(14, 'days').toISOString(),
                        endAt: futureDate.toISOString()
                    }
                }
            }
        },
        limit: 500
    });

    const orderTimestamps = [];
    const auditLog = [];
    const activeOrders = [];

    const allOrders = (ordersResult.result.orders || []).filter(o => {
        if (o.referenceId === 'POS_BAKE_TICKET') return false;
        const f = o.fulfillments?.[0];
        if (!f) return false;
        return f.state !== 'COMPLETED' && f.state !== 'CANCELED';
    });

    // Pass 1: Scheduled orders
    allOrders.forEach(order => {
        const fulfillment = order.fulfillments[0];
        const pickupDetails = fulfillment.pickupDetails;
        if (pickupDetails && pickupDetails.scheduleType === 'SCHEDULED' && pickupDetails.pickupAt) {
            const time = moment(pickupDetails.pickupAt).tz(locationTimezone);
            orderTimestamps.push(time.valueOf());
            auditLog.push(`[SCHEDULED] Order ${order.id.substring(0, 6)} -> Slot: ${time.format('ddd M/D h:mm A')}`);

            activeOrders.push({
                id: order.id,
                customerName: pickupDetails.recipient?.displayName || 'Online Customer',
                scheduleType: 'SCHEDULED',
                pickupTime: time,
                state: fulfillment.state,
                items: (order.lineItems || []).map(i => `${i.quantity}x ${i.name}`)
            });
        }
    });

    // Pass 2: ASAP orders (sorted chronologically, pushed in 15-min increments if blocked)
    const asapOrders = allOrders
        .filter(o => o.fulfillments[0]?.pickupDetails?.scheduleType === 'ASAP')
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    asapOrders.forEach(order => {
        const fulfillment = order.fulfillments[0];
        const pickupDetails = fulfillment.pickupDetails;
        const orderCreatedAt = moment(order.createdAt).tz(locationTimezone);
        const dayOfWeek = orderCreatedAt.format('ddd').toUpperCase();
        const createdMinutes = orderCreatedAt.hour() * 60 + orderCreatedAt.minute();

        const todaysHours = businessHours.find(period => period.dayOfWeek === dayOfWeek);

        let isOpenWhenOrdered = false;
        let baseEarliestTime = null;

        if (todaysHours) {
            const [startHour, startMin] = todaysHours.startLocalTime.split(':').map(Number);
            const [endHour, endMin] = todaysHours.endLocalTime.split(':').map(Number);
            const startMinutes = startHour * 60 + startMin;
            const endMinutes = endHour * 60 + endMin;

            if (createdMinutes >= startMinutes && createdMinutes < endMinutes) {
                isOpenWhenOrdered = true;
            } else if (createdMinutes < startMinutes) {
                baseEarliestTime = orderCreatedAt.clone().startOf('day').add(startMinutes, 'minutes');
            }
        }

        if (isOpenWhenOrdered) {
            baseEarliestTime = orderCreatedAt.clone();
        } else if (!baseEarliestTime) {
            baseEarliestTime = orderCreatedAt.clone().add(1, 'day').startOf('day').add(9, 'hours');
        }

        let candidateTime = baseEarliestTime.add(minPrepTimeMinutes, 'minutes');
        const roundedMinute = Math.ceil(candidateTime.minute() / SLOT_INTERVAL_MINUTES) * SLOT_INTERVAL_MINUTES;
        candidateTime.minute(roundedMinute).second(0).millisecond(0);

        while (!canBookSlot(candidateTime, orderTimestamps, maxOrdersPerWindow)) {
            candidateTime.add(SLOT_INTERVAL_MINUTES, 'minutes');
        }

        orderTimestamps.push(candidateTime.valueOf());
        auditLog.push(`[ASAP] Order ${order.id.substring(0, 6)} (Placed: ${orderCreatedAt.format('ddd M/D h:mm A')}) -> Slot: ${candidateTime.format('ddd M/D h:mm A')}`);

        activeOrders.push({
            id: order.id,
            customerName: pickupDetails?.recipient?.displayName || 'Walk-Up / Online',
            scheduleType: 'ASAP',
            pickupTime: candidateTime.clone(),
            state: fulfillment.state,
            items: (order.lineItems || []).map(i => `${i.quantity}x ${i.name}`)
        });
    });

    activeOrders.sort((a, b) => a.pickupTime.valueOf() - b.pickupTime.valueOf());

    return { orderTimestamps, auditLog, activeOrders };
}

// Helper 3: Find Next Available Pickup Time
function findNextAvailablePickupTime(
    businessHours,
    orderTimestamps,
    locationTimezone = LOCATION_TIMEZONE,
    minPrepTimeMinutes = MIN_PREP_TIME_MINUTES,
    maxOrdersPerWindow = MAX_ORDERS_PER_WINDOW
) {
    if (!businessHours || businessHours.length === 0) return null;

    const now = moment().tz(locationTimezone);
    let candidateTime = now.clone().add(minPrepTimeMinutes, 'minutes');
    const roundedMinute = Math.ceil(candidateTime.minute() / SLOT_INTERVAL_MINUTES) * SLOT_INTERVAL_MINUTES;
    candidateTime.minute(roundedMinute).second(0).millisecond(0);

    let iterations = 0;
    const maxIterations = 1000;

    while (iterations < maxIterations) {
        iterations++;

        const dayOfWeek = candidateTime.format('ddd').toUpperCase();
        const candidateMinutes = candidateTime.hour() * 60 + candidateTime.minute();
        const dayPeriods = businessHours.filter(period => period.dayOfWeek === dayOfWeek);

        if (dayPeriods.length === 0) {
            candidateTime.add(1, 'day').startOf('day');
            continue;
        }

        let isWithinHours = false;
        for (const period of dayPeriods) {
            const [startHour, startMin] = period.startLocalTime.split(':').map(Number);
            const [endHour, endMin] = period.endLocalTime.split(':').map(Number);
            const startMinutes = startHour * 60 + startMin;
            const endMinutes = endHour * 60 + endMin;

            if (candidateMinutes >= startMinutes && candidateMinutes < endMinutes) {
                const minutesSinceOpening = candidateMinutes - startMinutes;
                if (minutesSinceOpening >= minPrepTimeMinutes) {
                    isWithinHours = true;
                    break;
                }
            }
        }

        if (isWithinHours && canBookSlot(candidateTime, orderTimestamps, maxOrdersPerWindow)) {
            return candidateTime;
        }

        candidateTime.add(SLOT_INTERVAL_MINUTES, 'minutes');
    }

    return null;
}

// ==========================================
// COOKIE BAKE BOARD API (UPSTASH REDIS)
// ==========================================
app.get('/api/cookie-status', async (req, res) => {
    const [state, squareExtras] = await Promise.all([
        loadBoardState(),
        getSquareCatalogExtras()
    ]);
    res.json({ cookies: mergeCookiesFromState(state), squareExtras });
});

app.post('/api/cookie-status', async (req, res) => {
    try {
        const { action, id, name, onHand, inOven, readyAt } = req.body;
        const state = await loadBoardState();

        if (action === 'resetAll') {
            const freshState = { cookieBakeStatus: {}, extraCookies: [] };
            await saveBoardState(freshState);
            return res.json({ success: true, cookies: mergeCookiesFromState(freshState) });
        }

        if (action === 'addCookie') {
            const cleanName = String(name || '').trim();
            if (!cleanName) {
                return res.status(400).json({ error: 'Cookie name is required' });
            }

            const existing = [...HARDCODED_COOKIES, ...state.extraCookies].find(
                c => normalizeName(c.name) === normalizeName(cleanName)
            );

            if (existing) {
                return res.json({ success: true, addedId: existing.id, cookies: mergeCookiesFromState(state) });
            }

            const newId = id || ('custom-' + normalizeName(cleanName));
            state.extraCookies.push({ id: newId, name: cleanName });
            await saveBoardState(state);
            return res.json({ success: true, addedId: newId, cookies: mergeCookiesFromState(state) });
        }

        if (!id) {
            return res.status(400).json({ error: 'Cookie id is required' });
        }

        const current = state.cookieBakeStatus[id] || { onHand: 0, inOven: 0, readyAt: null };

        if (action === 'outOfOven') {
            state.cookieBakeStatus[id] = {
                onHand: Math.max(0, (current.onHand || 0) + (current.inOven || 0)),
                inOven: 0,
                readyAt: null
            };
        } else {
            state.cookieBakeStatus[id] = {
                onHand: onHand !== undefined ? Math.max(0, Number(onHand) || 0) : current.onHand,
                inOven: inOven !== undefined ? Math.max(0, Number(inOven) || 0) : current.inOven,
                readyAt: readyAt !== undefined ? readyAt : current.readyAt
            };
        }

        await saveBoardState(state);
        res.json({ success: true, cookies: mergeCookiesFromState(state) });
    } catch (error) {
        console.error('❌ Error updating cookie status:', error);
        res.status(500).json({ error: 'Failed to update cookie status' });
    }
});

// ==========================================
// RENDER LIVE STATUS + BAKER CONTROLS (/)
// ==========================================
app.get('/', async (req, res) => {
    try {
        const locationResult = await squareClient.locationsApi.retrieveLocation(process.env.SQUARE_LOCATION_ID);
        const businessHours = locationResult.result.location.businessHours?.periods || [];

        const [{ orderTimestamps, activeOrders }, squareExtras, boardState] = await Promise.all([
            buildSharedTimeline(squareClient, process.env.SQUARE_LOCATION_ID, businessHours),
            getSquareCatalogExtras(),
            loadBoardState()
        ]);
        const cookies = mergeCookiesFromState(boardState);
        const totalInOven = cookies.reduce((sum, c) => sum + (c.inOven || 0), 0);

        const nextPickup = findNextAvailablePickupTime(businessHours, orderTimestamps);
        const now = moment().tz(LOCATION_TIMEZONE);

        let nextPickupDisplay = 'No available pickup times';
        if (nextPickup) {
            const isToday = nextPickup.isSame(now, 'day');
            nextPickupDisplay = isToday
                ? `Today at ${nextPickup.format('h:mm A')}`
                : nextPickup.format('ddd, MMM D [at] h:mm A');
        }

        const ordersHtml = activeOrders.length === 0
            ? `<div class="empty">No active orders right now.</div>`
            : activeOrders.map(order => `
                <div class="card">
                    <div class="card-top">
                        <span class="time">${order.pickupTime.format('ddd M/D • h:mm A')}</span>
                        <span class="badge ${order.scheduleType.toLowerCase()}">${order.scheduleType}</span>
                    </div>
                    <div class="customer">${order.customerName} <span class="state">(${order.state})</span></div>
                    <ul class="items">
                        ${order.items.map(item => `<li>${item}</li>`).join('')}
                    </ul>
                </div>
            `).join('');

        const safeCookiesJson = JSON.stringify(cookies).replace(/</g, '\\u003c');
        const safeSquareExtrasJson = JSON.stringify(squareExtras).replace(/</g, '\\u003c');

        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Cookie Runner • Live Status</title>
    <style>
        * { box-sizing: border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8f9fa; color: #1f2937; margin: 0; padding: 18px; }
        .container { max-width: 600px; margin: 0 auto; }
        header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
        h1 { font-size: 1.35rem; margin: 0; color: #b91c1c; }
        .header-actions { display: flex; gap: 8px; }
        .btn { background: #b91c1c; color: #fff; border: none; padding: 8px 13px; border-radius: 8px; font-weight: 600; cursor: pointer; text-decoration: none; font-size: 0.85rem; }
        .btn-secondary { background: #e5e7eb; color: #1f2937; }
        .hero { background: #fff; border-left: 5px solid #b91c1c; border-radius: 10px; padding: 16px; box-shadow: 0 2px 6px rgba(0,0,0,0.06); margin-bottom: 20px; }
        .hero-grid { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; }
        .hero-label { font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; margin-bottom: 4px; }
        .hero-time { font-size: 1.5rem; font-weight: 700; color: #111827; }
        .hero-oven { background: #fef3c7; border-radius: 10px; padding: 10px 14px; text-align: center; min-width: 115px; }
        .hero-oven-num { font-size: 1.45rem; font-weight: 800; color: #92400e; line-height: 1.1; }
        .hero-oven-label { font-size: 0.74rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #92400e; margin-top: 2px; }
        .hero-sub { font-size: 0.82rem; color: #6b7280; margin-top: 8px; }
        h2 { font-size: 1.05rem; margin: 22px 0 10px 0; display: flex; justify-content: space-between; align-items: center; }
        .card { background: #fff; border-radius: 10px; padding: 13px 15px; margin-bottom: 10px; box-shadow: 0 1px 4px rgba(0,0,0,0.05); }
        .card-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 5px; }
        .time { font-weight: 700; color: #111827; }
        .badge { font-size: 0.72rem; font-weight: 700; padding: 3px 8px; border-radius: 999px; }
        .badge.asap { background: #fee2e2; color: #991b1b; }
        .badge.scheduled { background: #dbeafe; color: #1e40af; }
        .customer { font-weight: 600; margin-bottom: 5px; }
        .state { font-weight: 400; font-size: 0.84rem; color: #6b7280; }
        .items { margin: 0; padding-left: 18px; font-size: 0.9rem; color: #374151; }
        .empty { background: #fff; border-radius: 10px; padding: 18px; text-align: center; color: #6b7280; font-size: 0.9rem; }

        /* Cookie Summary Board */
        .board-table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 10px; overflow: hidden; box-shadow: 0 1px 4px rgba(0,0,0,0.05); }
        .board-table th, .board-table td { padding: 9px 12px; text-align: left; border-bottom: 1px solid #f3f4f6; font-size: 0.9rem; }
        .board-table th { background: #f9fafb; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; color: #6b7280; }
        .board-table tr:last-child td { border-bottom: none; }
        .pill-green { background: #dcfce7; color: #166534; font-weight: 700; padding: 2px 8px; border-radius: 999px; font-size: 0.82rem; }
        .pill-amber { background: #fef3c7; color: #92400e; font-weight: 700; padding: 2px 8px; border-radius: 999px; font-size: 0.82rem; }
        .muted { color: #9ca3af; }

        /* Condensed Add-from-Square Bar */
        .add-bar { display: flex; gap: 8px; margin-bottom: 12px; }
        .add-input { flex: 1; padding: 9px 12px; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; font-size: 0.9rem; color: #111827; }
        .add-btn { background: #374151; color: #fff; border: none; padding: 9px 14px; border-radius: 8px; font-weight: 600; font-size: 0.86rem; cursor: pointer; white-space: nowrap; }

        /* Compact Tap-to-Expand Baker Controls */
        .divider { border: none; border-top: 2px dashed #e5e7eb; margin: 28px 0 18px 0; }
        .baker-list { background: #fff; border-radius: 10px; overflow: hidden; box-shadow: 0 1px 4px rgba(0,0,0,0.06); }
        .baker-item { border-bottom: 1px solid #f3f4f6; }
        .baker-item:last-child { border-bottom: none; }
        .baker-header { width: 100%; background: #fff; border: none; padding: 13px 15px; display: flex; justify-content: space-between; align-items: center; cursor: pointer; text-align: left; }
        .baker-header:active { background: #f9fafb; }
        .baker-title { font-weight: 700; font-size: 0.96rem; color: #111827; }
        .baker-meta { display: flex; align-items: center; gap: 6px; font-size: 0.82rem; }
        .chevron { color: #9ca3af; font-size: 0.8rem; margin-left: 4px; }
        .baker-body { padding: 4px 15px 14px 15px; background: #fafafa; border-top: 1px solid #f3f4f6; }
        .control-row { display: flex; justify-content: space-between; align-items: center; margin-top: 10px; gap: 8px; flex-wrap: wrap; }
        .control-label { font-size: 0.86rem; color: #4b5563; font-weight: 600; }
        .stepper { display: flex; align-items: center; gap: 10px; }
        .step-btn { width: 38px; height: 38px; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; font-size: 1.2rem; font-weight: 700; cursor: pointer; color: #111827; }
        .step-btn:active { background: #e5e7eb; }
        .step-val { font-size: 1.05rem; font-weight: 700; min-width: 26px; text-align: center; }
        .timer-row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
        .timer-btn { padding: 6px 10px; border-radius: 6px; border: 1px solid #d1d5db; background: #fff; font-size: 0.82rem; font-weight: 600; cursor: pointer; color: #374151; }
        .timer-btn:active { background: #e5e7eb; }
        .custom-min-input { width: 58px; padding: 6px 7px; border-radius: 6px; border: 1px solid #d1d5db; font-size: 0.82rem; text-align: center; }
        .exact-time-input { padding: 5px 8px; border-radius: 6px; border: 1px solid #d1d5db; font-size: 0.84rem; background: #fff; color: #111827; }
        .out-btn { background: #16a34a; color: #fff; border: none; padding: 8px 12px; border-radius: 8px; font-weight: 600; font-size: 0.84rem; cursor: pointer; }
        .out-btn:disabled { background: #d1d5db; color: #6b7280; cursor: not-allowed; }
        .ready-tag { font-size: 0.8rem; color: #92400e; font-weight: 600; }
        .reset-btn { background: #fff; color: #b91c1c; border: 1px solid #fca5a5; padding: 6px 12px; border-radius: 8px; font-size: 0.82rem; font-weight: 600; cursor: pointer; }

        footer { margin-top: 26px; font-size: 0.8rem; color: #9ca3af; text-align: center; }
        footer a { color: #6b7280; margin: 0 8px; }
    </style>
</head>
<body>
    <div class="container">
        <header>
            <h1>Cookie Runner Status</h1>
            <div class="header-actions">
                <a href="/trailer" class="btn btn-secondary">Trailer Stock</a>
                <a href="#baker-controls" class="btn btn-secondary">Baker Controls</a>
                <a href="/" class="btn">Refresh</a>
            </div>
        </header>

        <div class="hero">
            <div class="hero-grid">
                <div>
                    <div class="hero-label">Next Available Pickup</div>
                    <div class="hero-time">${nextPickupDisplay}</div>
                </div>
                <div class="hero-oven">
                    <div class="hero-oven-num" id="total-in-oven">${totalInOven}</div>
                    <div class="hero-oven-label">In Oven Now</div>
                </div>
            </div>
            <div class="hero-sub">Updated ${now.format('h:mm:ss A')} CT</div>
        </div>

        <h2>Cookie Board</h2>
        <div id="cookie-summary"></div>

        <h2>Active Orders (${activeOrders.length})</h2>
        ${ordersHtml}

        <hr class="divider" />

        <h2 id="baker-controls">
            <span>Baker Controls</span>
            <button class="reset-btn" onclick="resetAllCookies()">Reset All</button>
        </h2>

        <div class="add-bar">
            <input id="square-search" class="add-input" list="square-cookies-list" placeholder="Add new cookie from Square..." />
            <datalist id="square-cookies-list"></datalist>
            <button class="add-btn" onclick="addCookieFromBar()">+ Add</button>
        </div>

        <div id="baker-list" class="baker-list"></div>

        <footer>
            <a href="/api/debug-timeline">Timeline JSON</a> •
            <a href="/api/debug-orders">Orders JSON</a> •
            <a href="/api/cookie-status">Cookie JSON</a>
        </footer>
    </div>

    <script>
        let cookies = ${safeCookiesJson};
        const squareExtras = ${safeSquareExtrasJson};
        let expandedId = null;

        function populateSquareDropdown() {
            const list = document.getElementById('square-cookies-list');
            list.innerHTML = squareExtras.map(item => '<option value="' + item.name.replace(/"/g, '&quot;') + '"></option>').join('');
        }

        function formatReadyTime(iso) {
            if (!iso) return '';
            const d = new Date(iso);
            return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        }

        function formatTimeForInput(iso) {
            if (!iso) return '';
            const d = new Date(iso);
            const hh = String(d.getHours()).padStart(2, '0');
            const mm = String(d.getMinutes()).padStart(2, '0');
            return hh + ':' + mm;
        }

        function toggleCookie(id) {
            expandedId = expandedId === id ? null : id;
            renderBakerControls();
        }

        function renderSummary() {
            const totalInOvenEl = document.getElementById('total-in-oven');
            if (totalInOvenEl) {
                const total = cookies.reduce((sum, c) => sum + (c.inOven || 0), 0);
                totalInOvenEl.textContent = total;
            }

            const container = document.getElementById('cookie-summary');
            const active = cookies.filter(c => c.onHand > 0 || c.inOven > 0 || c.readyAt);

            if (active.length === 0) {
                container.innerHTML = '<div class="empty">No cookie counts set yet. Tap a cookie in Baker Controls below to update.</div>';
                return;
            }

            const rows = active.map(c => {
                const onHandHtml = c.onHand > 0 ? '<span class="pill-green">' + c.onHand + '</span>' : '<span class="muted">0</span>';
                const inOvenHtml = c.inOven > 0 ? '<span class="pill-amber">' + c.inOven + '</span>' : '<span class="muted">0</span>';
                const readyHtml = c.readyAt ? formatReadyTime(c.readyAt) : '<span class="muted">-</span>';
                return '<tr><td><strong>' + c.name + '</strong></td><td>' + onHandHtml + '</td><td>' + inOvenHtml + '</td><td>' + readyHtml + '</td></tr>';
            }).join('');

            container.innerHTML =
                '<table class="board-table">' +
                '<thead><tr><th>Cookie</th><th>On Hand</th><th>In Oven</th><th>Ready</th></tr></thead>' +
                '<tbody>' + rows + '</tbody>' +
                '</table>';
        }

        function renderBakerControls() {
            const container = document.getElementById('baker-list');
            container.innerHTML = cookies.map(c => {
                const isOpen = expandedId === c.id;
                const onHandBadge = c.onHand > 0 ? '<span class="pill-green">' + c.onHand + ' ready</span>' : '';
                const inOvenBadge = c.inOven > 0 ? '<span class="pill-amber">' + c.inOven + ' oven</span>' : '';
                const emptyLabel = (!onHandBadge && !inOvenBadge) ? '<span class="muted">0</span>' : '';
                const readyText = c.readyAt ? 'Ready ~' + formatReadyTime(c.readyAt) : 'No timer';
                const timeInputVal = formatTimeForInput(c.readyAt);

                const bodyHtml = isOpen ? (
                    '<div class="baker-body">' +
                        '<div class="control-row">' +
                            '<span class="control-label">On Hand</span>' +
                            '<div class="stepper">' +
                                '<button class="step-btn" onclick="adjust(\\'' + c.id + '\\', \\'onHand\\', -1)">-</button>' +
                                '<span class="step-val">' + c.onHand + '</span>' +
                                '<button class="step-btn" onclick="adjust(\\'' + c.id + '\\', \\'onHand\\', 1)">+</button>' +
                            '</div>' +
                        '</div>' +
                        '<div class="control-row">' +
                            '<span class="control-label">In Oven</span>' +
                            '<div class="stepper">' +
                                '<button class="step-btn" onclick="adjust(\\'' + c.id + '\\', \\'inOven\\', -1)">-</button>' +
                                '<span class="step-val">' + c.inOven + '</span>' +
                                '<button class="step-btn" onclick="adjust(\\'' + c.id + '\\', \\'inOven\\', 1)">+</button>' +
                            '</div>' +
                        '</div>' +
                        '<div class="control-row">' +
                            '<div class="timer-row">' +
                                '<button class="timer-btn" onclick="setTimer(\\'' + c.id + '\\', 15)">+15m</button>' +
                                '<button class="timer-btn" onclick="setTimer(\\'' + c.id + '\\', 20)">+20m</button>' +
                                '<button class="timer-btn" onclick="setTimer(\\'' + c.id + '\\', 30)">+30m</button>' +
                                '<input type="number" min="1" max="240" id="custom-min-' + c.id + '" class="custom-min-input" placeholder="min" />' +
                                '<button class="timer-btn" onclick="setCustomTimer(\\'' + c.id + '\\')">Set</button>' +
                            '</div>' +
                        '</div>' +
                        '<div class="control-row">' +
                            '<div class="timer-row">' +
                                '<span class="control-label">Exact Ready Time</span>' +
                                '<input type="time" id="exact-time-' + c.id + '" class="exact-time-input" value="' + timeInputVal + '" />' +
                                '<button class="timer-btn" onclick="setExactTime(\\'' + c.id + '\\')">Set Time</button>' +
                                '<button class="timer-btn" onclick="clearTimer(\\'' + c.id + '\\')">Clear</button>' +
                            '</div>' +
                        '</div>' +
                        '<div class="control-row">' +
                            '<span class="ready-tag">' + readyText + '</span>' +
                            '<button class="out-btn" ' + (c.inOven === 0 ? 'disabled' : '') + ' onclick="outOfOven(\\'' + c.id + '\\')">Out of Oven</button>' +
                        '</div>' +
                    '</div>'
                ) : '';

                return (
                    '<div class="baker-item">' +
                        '<button class="baker-header" onclick="toggleCookie(\\'' + c.id + '\\')">' +
                            '<span class="baker-title">' + c.name + '</span>' +
                            '<span class="baker-meta">' + onHandBadge + inOvenBadge + emptyLabel + '<span class="chevron">' + (isOpen ? '▲' : '▼') + '</span></span>' +
                        '</button>' +
                        bodyHtml +
                    '</div>'
                );
            }).join('');
        }

        async function saveUpdate(payload) {
            try {
                const res = await fetch('/api/cookie-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if (data.cookies) {
                    cookies = data.cookies;
                    if (data.addedId) {
                        expandedId = data.addedId;
                    }
                    renderSummary();
                    renderBakerControls();
                }
            } catch (err) {
                alert('Could not save update. Please try again.');
            }
        }

        function addCookieFromBar() {
            const input = document.getElementById('square-search');
            const val = input.value.trim();
            if (!val) return;

            const match = squareExtras.find(item => item.name.toLowerCase() === val.toLowerCase());
            saveUpdate({
                action: 'addCookie',
                id: match ? match.id : undefined,
                name: match ? match.name : val
            });
            input.value = '';
        }

        function adjust(id, field, delta) {
            const item = cookies.find(c => c.id === id);
            if (!item) return;
            const nextVal = Math.max(0, (item[field] || 0) + delta);
            item[field] = nextVal;
            renderSummary();
            renderBakerControls();
            saveUpdate({ id, [field]: nextVal });
        }

        function setTimer(id, minutes) {
            const item = cookies.find(c => c.id === id);
            if (!item) return;
            const readyAt = new Date(Date.now() + minutes * 60000).toISOString();
            item.readyAt = readyAt;
            renderSummary();
            renderBakerControls();
            saveUpdate({ id, readyAt });
        }

        function setCustomTimer(id) {
            const input = document.getElementById('custom-min-' + id);
            const mins = parseInt(input?.value, 10);
            if (!mins || mins <= 0) return;
            setTimer(id, mins);
        }

        function setExactTime(id) {
            const input = document.getElementById('exact-time-' + id);
            const val = input?.value;
            if (!val) return;

            const [hours, minutes] = val.split(':').map(Number);
            const target = new Date();
            target.setHours(hours, minutes, 0, 0);

            const readyAt = target.toISOString();
            const item = cookies.find(c => c.id === id);
            if (!item) return;
            item.readyAt = readyAt;
            renderSummary();
            renderBakerControls();
            saveUpdate({ id, readyAt });
        }

        function clearTimer(id) {
            const item = cookies.find(c => c.id === id);
            if (!item) return;
            item.readyAt = null;
            renderSummary();
            renderBakerControls();
            saveUpdate({ id, readyAt: null });
        }

        function outOfOven(id) {
            const item = cookies.find(c => c.id === id);
            if (!item || item.inOven === 0) return;
            item.onHand += item.inOven;
            item.inOven = 0;
            item.readyAt = null;
            renderSummary();
            renderBakerControls();
            saveUpdate({ id, action: 'outOfOven' });
        }

        function resetAllCookies() {
            if (!confirm('Reset all On Hand and In Oven counts to 0?')) return;
            expandedId = null;
            saveUpdate({ action: 'resetAll' });
        }

        populateSquareDropdown();
        renderSummary();
        renderBakerControls();

        setInterval(async () => {
            const nowMs = Date.now();
            const hasExpiredTimer = cookies.some(
                c => c.readyAt && new Date(c.readyAt).getTime() <= nowMs
            );

            if (hasExpiredTimer) {
                try {
                    const res = await fetch('/api/cookie-status');
                    const data = await res.json();
                    if (data.cookies) {
                        cookies = data.cookies;
                        renderSummary();
                        renderBakerControls();
                    }
                } catch (err) {
                    console.warn('Auto-refresh failed:', err);
                }
            }
        }, 15000);
    </script>
</body>
</html>`);
    } catch (error) {
        console.error('❌ Dashboard Error:', error);
        res.status(500).send(`<h2>Cookie Runner Backend is live</h2><p>Could not load live status: ${error.message}</p>`);
    }
});

// ==========================================
// TRAILER LIVE STOCK PAGE (/trailer)
// ==========================================
app.get('/trailer', async (req, res) => {
    try {
        const escapeHtml = (str) => String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');

        const locationId = process.env.SQUARE_LOCATION_ID;

        const allCatalogObjects = [];
        let catalogCursor = undefined;
        do {
            const catalogRes = await squareClient.catalogApi.listCatalog(catalogCursor, 'ITEM,CATEGORY');
            if (catalogRes.result.objects) {
                allCatalogObjects.push(...catalogRes.result.objects);
            }
            catalogCursor = catalogRes.result.cursor;
        } while (catalogCursor);
        const categoryMap = {};
        allCatalogObjects.forEach(obj => {
            if (obj.type === 'CATEGORY' && obj.categoryData?.name) {
                categoryMap[obj.id] = obj.categoryData.name;
            }
        });

        const countMap = {};
        let invCursor = undefined;
        do {
            const invRes = await squareClient.inventoryApi.batchRetrieveInventoryCounts({
                locationIds: [locationId],
                states: ['IN_STOCK'],
                cursor: invCursor
            });
            (invRes.result.counts || []).forEach(c => {
                countMap[c.catalogObjectId] = Number(c.quantity) || 0;
            });
            invCursor = invRes.result.cursor;
        } while (invCursor);

        const allCategoryNames = new Set();
        const allCatalogItems = [];

        allCatalogObjects.forEach(obj => {
            if (obj.type !== 'ITEM' || !obj.itemData?.name) return;
            const itemName = obj.itemData.name;

            const catIds = [];
            if (obj.itemData.categoryId) catIds.push(obj.itemData.categoryId);
            if (obj.itemData.reportingCategory?.id) catIds.push(obj.itemData.reportingCategory.id);
            if (Array.isArray(obj.itemData.categories)) {
                obj.itemData.categories.forEach(c => { if (c.id) catIds.push(c.id); });
            }

            const itemCategories = [...new Set(catIds.map(id => categoryMap[id]).filter(Boolean))];
            if (itemCategories.length === 0) itemCategories.push('Uncategorized');
            itemCategories.forEach(name => allCategoryNames.add(name));

            (obj.itemData.variations || []).forEach(v => {
                const vName = v.itemVariationData?.name;
                const displayName = (vName && vName !== 'Regular') ? `${itemName} (${vName})` : itemName;
                const locOverride = (v.itemVariationData?.locationOverrides || []).find(o => o.locationId === locationId);
                const isSoldOut = locOverride?.soldOut === true;
                const isTracked = locOverride?.trackInventory !== undefined
                    ? locOverride.trackInventory === true
                    : v.itemVariationData?.trackInventory === true;
                if (!isTracked) return;

                const hasCount = countMap[v.id] !== undefined;
                const qty = isSoldOut ? 0 : (hasCount ? countMap[v.id] : 0);

                allCatalogItems.push({ name: displayName, qty, rawQty: countMap[v.id] ?? null, isTracked, isSoldOut, categories: itemCategories });
            });
        });

        const sortedCategories = [...allCategoryNames].sort((a, b) => a.localeCompare(b));
        let selectedCategory = req.query.category;
        if (!selectedCategory) {
            const trailerCat = sortedCategories.find(c => c.toLowerCase().includes('trailer'));
            selectedCategory = trailerCat || 'ALL';
        }

        const items = selectedCategory === 'ALL'
            ? allCatalogItems
            : allCatalogItems.filter(i => i.categories.includes(selectedCategory));

        items.sort((a, b) => (b.qty - a.qty) || a.name.localeCompare(b.name));

        const locationName = selectedCategory === 'ALL' ? 'All Categories' : selectedCategory;
        const inStockItems = items.filter(i => i.qty > 0);
        const totalUnits = inStockItems.reduce((sum, i) => sum + i.qty, 0);
        const now = moment().tz(LOCATION_TIMEZONE);
        const safeItemsJson = JSON.stringify(items).replace(/</g, '\\u003c');

        if (req.query.debug === '1') {
            return res.json({
                totalCatalogObjects: allCatalogObjects.length,
                totalItemsFound: allCatalogItems.length,
                categories: sortedCategories,
                items: allCatalogItems.map(i => ({ name: i.name, qty: i.qty, rawQty: i.rawQty, isSoldOut: i.isSoldOut, categories: i.categories }))
            });
        }

        const categorySwitcherHtml = `<div class="loc-bar">
            <a href="/trailer?category=ALL" class="loc-pill ${selectedCategory === 'ALL' ? 'active' : ''}">All</a>
            ${sortedCategories.map(cat =>
                `<a href="/trailer?category=${encodeURIComponent(cat)}" class="loc-pill ${cat === selectedCategory ? 'active' : ''}">${escapeHtml(cat)}</a>`
            ).join('')}
        </div>`;

        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Cookie Runner • Trailer Stock</title>
    <style>
        * { box-sizing: border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8f9fa; color: #1f2937; margin: 0; padding: 18px; }
        .container { max-width: 600px; margin: 0 auto; }
        header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
        h1 { font-size: 1.35rem; margin: 0; color: #b91c1c; }
        .header-actions { display: flex; gap: 8px; }
        .btn { background: #b91c1c; color: #fff; border: none; padding: 8px 13px; border-radius: 8px; font-weight: 600; cursor: pointer; text-decoration: none; font-size: 0.85rem; }
        .btn-secondary { background: #e5e7eb; color: #1f2937; }
        .loc-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
        .loc-pill { padding: 6px 12px; border-radius: 999px; background: #e5e7eb; color: #374151; text-decoration: none; font-size: 0.82rem; font-weight: 600; }
        .loc-pill.active { background: #b91c1c; color: #fff; }
        .hero { background: #fff; border-left: 5px solid #b91c1c; border-radius: 10px; padding: 16px; box-shadow: 0 2px 6px rgba(0,0,0,0.06); margin-bottom: 16px; }
        .hero-grid { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
        .hero-label { font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; margin-bottom: 4px; }
        .hero-title { font-size: 1.35rem; font-weight: 700; color: #111827; }
        .hero-stat { background: #dcfce7; border-radius: 10px; padding: 10px 14px; text-align: center; min-width: 105px; }
        .hero-stat-num { font-size: 1.4rem; font-weight: 800; color: #166534; line-height: 1.1; }
        .hero-stat-label { font-size: 0.72rem; font-weight: 700; text-transform: uppercase; color: #166534; margin-top: 2px; }
        .hero-sub { font-size: 0.82rem; color: #6b7280; margin-top: 8px; }
        .filter-bar { display: flex; gap: 8px; margin-bottom: 12px; }
        .search-input { flex: 1; padding: 9px 12px; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; font-size: 0.9rem; }
        .toggle-btn { background: #fff; color: #374151; border: 1px solid #d1d5db; padding: 9px 12px; border-radius: 8px; font-weight: 600; font-size: 0.84rem; cursor: pointer; white-space: nowrap; }
        .toggle-btn.active { background: #1f2937; color: #fff; border-color: #1f2937; }
        .board-table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 10px; overflow: hidden; box-shadow: 0 1px 4px rgba(0,0,0,0.05); }
        .board-table th, .board-table td { padding: 10px 14px; text-align: left; border-bottom: 1px solid #f3f4f6; font-size: 0.92rem; }
        .board-table th { background: #f9fafb; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; color: #6b7280; }
        .board-table tr:last-child td { border-bottom: none; }
        .qty-col { text-align: right; width: 90px; }
        .pill-green { background: #dcfce7; color: #166534; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-size: 0.84rem; }
        .pill-gray { background: #f3f4f6; color: #6b7280; font-weight: 600; padding: 3px 10px; border-radius: 999px; font-size: 0.82rem; }
        .empty { background: #fff; border-radius: 10px; padding: 20px; text-align: center; color: #6b7280; font-size: 0.9rem; }
    </style>
</head>
<body>
    <div class="container">
        <header>
            <h1>Trailer Stock</h1>
            <div class="header-actions">
                <a href="/" class="btn btn-secondary">Live Status</a>
                <a href="/trailer?category=${encodeURIComponent(selectedCategory)}" class="btn">Refresh</a>
            </div>
        </header>

        ${categorySwitcherHtml}

        <div class="hero">
            <div class="hero-grid">
                <div>
                    <div class="hero-label">Square POS Inventory</div>
                    <div class="hero-title">${escapeHtml(locationName)}</div>
                </div>
                <div class="hero-stat">
                    <div class="hero-stat-num">${totalUnits}</div>
                    <div class="hero-stat-label">Total In Stock</div>
                </div>
            </div>
            <div class="hero-sub">${inStockItems.length} item${inStockItems.length === 1 ? '' : 's'} in stock • Updated ${now.format('h:mm:ss A')} CT</div>
        </div>

        <div class="filter-bar">
            <input id="search-box" class="search-input" placeholder="Filter items..." oninput="renderTable()" />
            <button id="toggle-all-btn" class="toggle-btn" onclick="toggleShowAll()">In Stock Only</button>
        </div>

        <div id="stock-list"></div>
    </div>

    <script>
        const allItems = ${safeItemsJson};
        let showAll = true;

        function toggleShowAll() {
            showAll = !showAll;
            const btn = document.getElementById('toggle-all-btn');
            btn.textContent = showAll ? 'In Stock Only' : 'Show All';
            btn.classList.toggle('active', !showAll);
            renderTable();
        }

        function renderTable() {
            const query = (document.getElementById('search-box').value || '').trim().toLowerCase();
            const filtered = allItems.filter(item => {
                if (!showAll && item.qty <= 0) return false;
                if (query && !item.name.toLowerCase().includes(query)) return false;
                return true;
            });

            const container = document.getElementById('stock-list');
            if (filtered.length === 0) {
                container.innerHTML = '<div class="empty">No matching items in stock.</div>';
                return;
            }

            const rows = filtered.map(item => {
                const badge = item.qty > 0
                    ? '<span class="pill-green">' + item.qty + '</span>'
                    : '<span class="pill-gray">0</span>';
                return '<tr><td><strong>' + item.name + '</strong></td><td class="qty-col">' + badge + '</td></tr>';
            }).join('');

            container.innerHTML =
                '<table class="board-table">' +
                '<thead><tr><th>Item</th><th class="qty-col">In Stock</th></tr></thead>' +
                '<tbody>' + rows + '</tbody>' +
                '</table>';
        }

        renderTable();
    </script>
</body>
</html>`);
    } catch (error) {
        console.error('❌ Trailer Stock Error:', error);
        res.status(500).send(`<h2>Trailer Stock Error</h2><p>${error.message}</p>`);
    }
});

// INVENTORY ENDPOINT
app.get('/api/inventory', async (req, res) => {
    try {
        const { result } = await squareClient.catalogApi.searchCatalogObjects({
            objectTypes: ['ITEM', 'CATEGORY'],
            includeRelatedObjects: true
        });

        const imageMap = {};
        const modifierGroupMap = {};
        const categoryMap = {};

        if (result.objects) {
            result.objects.forEach(obj => {
                if (obj.type === 'CATEGORY' && obj.categoryData) {
                    categoryMap[obj.id] = obj.categoryData.name;
                }
            });
        }

        if (result.relatedObjects) {
            result.relatedObjects.forEach(obj => {
                if (obj.type === 'IMAGE' && obj.imageData) {
                    imageMap[obj.id] = obj.imageData.url;
                }

                if (obj.type === 'MODIFIER_LIST' && obj.modifierListData) {
                    const options = (obj.modifierListData.modifiers || [])
                        .filter(mod => {
                            const absentAtLocations = mod.absentAtLocationIds || [];
                            const isAbsent = absentAtLocations.includes(process.env.SQUARE_LOCATION_ID);
                            return !isAbsent;
                        })
                        .map(mod => {
                            const modifierData = mod.modifierData;
                            const allowsQuantity = modifierData.quantityEnabled === true;

                            return {
                                id: mod.id,
                                name: modifierData.name,
                                price: modifierData.priceMoney ? Number(modifierData.priceMoney.amount) / 100 : 0,
                                allowsQuantity: allowsQuantity
                            };
                        });

                    modifierGroupMap[obj.id] = {
                        id: obj.id,
                        name: obj.modifierListData.name,
                        modifiers: options,
                        selectionType: obj.modifierListData.selectionType || 'MULTIPLE'
                    };
                }
            });
        }

        let inventoryMap = {};
        try {
            console.log('🔍 Fetching inventory for location:', process.env.SQUARE_LOCATION_ID);

            const inventoryResult = await squareClient.inventoryApi.batchRetrieveInventoryCounts({
                locationIds: [process.env.SQUARE_LOCATION_ID]
            });

            if (inventoryResult.result.counts) {
                inventoryResult.result.counts.forEach(count => {
                    if (!inventoryMap[count.catalogObjectId]) {
                        inventoryMap[count.catalogObjectId] = {
                            quantity: Number(count.quantity) || 0,
                            state: count.state
                        };
                    } else {
                        const newQty = Number(count.quantity) || 0;
                        if (newQty > inventoryMap[count.catalogObjectId].quantity) {
                            inventoryMap[count.catalogObjectId] = {
                                quantity: newQty,
                                state: count.state
                            };
                        }
                    }
                });
            }
        } catch (invError) {
            console.warn('⚠️ Could not fetch inventory counts:', invError.message);
        }

        const formattedItems = result.objects.filter(obj => obj.type === 'ITEM').map(item => {
            const itemData = item.itemData;

            const variations = (itemData.variations || []).map(variation => {
                const variationData = variation.itemVariationData;

                let inventory = inventoryMap[variation.id];
                if (!inventory) {
                    inventory = inventoryMap[item.id];
                }

                const trackInventoryFlag = variationData.trackInventory === true;
                const hasInventoryData = !!inventory;
                const isStockManaged = hasInventoryData || trackInventoryFlag;

                let stockQuantity = null;
                if (inventory) {
                    stockQuantity = inventory.quantity;
                } else if (isStockManaged) {
                    stockQuantity = 0;
                }

                return {
                    id: variation.id,
                    name: variationData.name,
                    price: variationData.priceMoney ? Number(variationData.priceMoney.amount) / 100 : 0,
                    sku: variationData.sku || null,
                    stockQuantity: stockQuantity,
                    isStockManaged: isStockManaged
                };
            });

            const defaultVariation = variations[0] || { price: 0, stockQuantity: null, isStockManaged: false };
            const imageId = itemData.imageIds ? itemData.imageIds[0] : null;
            const imageUrl = imageId ? imageMap[imageId] : null;

            const linkedGroups = (itemData.modifierListInfo || [])
                .map(info => {
                    const baseGroup = modifierGroupMap[info.modifierListId];
                    if (!baseGroup) return null;

                    return {
                        id: baseGroup.id,
                        name: baseGroup.name,
                        modifiers: baseGroup.modifiers,
                        selectionType: (info.selectionType || baseGroup.selectionType) === 'SINGLE' ? 'single' : 'multiple',
                        minSelections: info.minSelectedModifiers !== undefined ? info.minSelectedModifiers : null,
                        maxSelections: info.maxSelectedModifiers !== undefined ? info.maxSelectedModifiers : null
                    };
                })
                .filter(Boolean);

            const isFeaturedCookie = (itemData.categories || []).some(cat => categoryMap[cat.id] === "Featured") ||
                                     (categoryMap[itemData.categoryId] === "Featured");

            return {
                id: item.id,
                name: itemData.name,
                category: (itemData.categoryId || itemData.categories?.[0]?.id) ? (categoryMap[itemData.categoryId || itemData.categories?.[0]?.id] || "Other Cookies") : "Other Cookies",
                subtitle: itemData.description || "Freshly baked",
                price: defaultVariation.price,
                imagePath: imageUrl,
                description: itemData.description || "",
                modifierGroups: linkedGroups.length > 0 ? linkedGroups : null,
                isFeatured: isFeaturedCookie,
                stockQuantity: defaultVariation.stockQuantity,
                isStockManaged: defaultVariation.isStockManaged,
                variations: variations
            };
        });

        res.json(formattedItems);

    } catch (error) {
        console.error("Error fetching Square inventory:", error);
        res.status(500).json({ error: "Failed to fetch inventory" });
    }
});

// CUSTOMER ENDPOINT
app.post('/api/customer', async (req, res) => {
    try {
        const { name, phone, email } = req.body;

        const searchResult = await squareClient.customersApi.searchCustomers({
            query: {
                filter: {
                    emailAddress: {
                        exact: email
                    }
                }
            }
        });

        if (searchResult.result.customers && searchResult.result.customers.length > 0) {
            const existingCustomer = searchResult.result.customers[0];
            return res.json({
                customerId: existingCustomer.id,
                isNew: false
            });
        }

        const createResult = await squareClient.customersApi.createCustomer({
            givenName: name.split(' ')[0],
            familyName: name.split(' ').slice(1).join(' ') || '',
            emailAddress: email,
            phoneNumber: phone
        });

        res.json({
            customerId: createResult.result.customer.id,
            isNew: true
        });

    } catch (error) {
        console.error('Error with customer:', error);
        res.status(500).json({
            error: 'Failed to process customer',
            details: error.message
        });
    }
});

// DISCOUNT CODE VALIDATION ENDPOINT
app.post('/api/validate-discount', async (req, res) => {
    try {
        const { discountCode, orderAmount } = req.body;

        if (!discountCode || orderAmount === undefined) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const { result } = await squareClient.catalogApi.searchCatalogObjects({
            objectTypes: ['DISCOUNT'],
            query: {
                textQuery: {
                    keywords: [discountCode.toUpperCase()]
                }
            }
        });

        if (!result.objects || result.objects.length === 0) {
            return res.status(404).json({ error: 'Discount code not found' });
        }

        const discount = result.objects[0];
        const discountData = discount.discountData;

        if (discountData.discountType === 'FIXED_AMOUNT') {
            const discountAmountMoney = discountData.amountMoney;
            const discountAmount = Number(discountAmountMoney.amount) / 100;
            const finalDiscount = Math.min(discountAmount, orderAmount);

            return res.json({
                valid: true,
                discountAmount: finalDiscount,
                discountType: 'FIXED_AMOUNT',
                discountValue: discountAmount
            });
        } else if (discountData.discountType === 'FIXED_PERCENTAGE') {
            const percentage = parseFloat(discountData.percentage);
            const discountAmount = (orderAmount * percentage) / 100;

            return res.json({
                valid: true,
                discountAmount: discountAmount,
                discountType: 'PERCENTAGE',
                discountPercentage: percentage
            });
        } else {
            return res.status(400).json({ error: 'Unsupported discount type' });
        }
    } catch (error) {
        console.error('❌ Error validating discount:', error);
        res.status(500).json({
            error: 'Failed to validate discount code',
            details: error.message
        });
    }
});

app.get('/api/orders/active', async (req, res) => {
    try {
        const customerId = req.query.customerId;

        if (!customerId) {
            return res.status(400).json({ error: 'customerId required' });
        }

        const { result } = await squareClient.ordersApi.searchOrders({
            locationIds: [process.env.SQUARE_LOCATION_ID],
            query: {
                filter: {
                    customerFilter: {
                        customerIds: [customerId]
                    },
                    stateFilter: {
                        states: ['OPEN', 'DRAFT', 'COMPLETED']
                    },
                    dateTimeFilter: {
                        createdAt: {
                            startAt: new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
                        }
                    }
                },
                sort: {
                    sortField: 'CREATED_AT',
                    sortOrder: 'DESC'
                }
            },
            limit: 50
        });

        const orders = (result.orders || [])
            .filter(order => {
                if (!order.fulfillments || order.fulfillments.length === 0) return false;
                return order.fulfillments.some(f => f.state !== 'COMPLETED' && f.state !== 'CANCELED');
            })
            .map(order => ({
                id: order.id,
                locationId: order.locationId,
                createdAt: order.createdAt,
                updatedAt: order.updatedAt,
                state: order.state,
                totalMoney: {
                    amount: Number(order.totalMoney.amount),
                    currency: order.totalMoney.currency
                },
                lineItems: order.lineItems?.map(item => ({
                    uid: item.uid,
                    name: item.name,
                    quantity: item.quantity,
                    basePriceMoney: item.basePriceMoney ? {
                        amount: Number(item.basePriceMoney.amount),
                        currency: item.basePriceMoney.currency
                    } : null
                })),
                fulfillments: order.fulfillments
            }));

        res.json(orders);
    } catch (error) {
        console.error('Error fetching active orders:', error);
        res.status(500).json({
            error: 'Failed to fetch active orders',
            details: error.message
        });
    }
});

app.get('/api/orders/past', async (req, res) => {
    try {
        const customerId = req.query.customerId;

        if (!customerId) {
            return res.status(400).json({ error: 'customerId required' });
        }

        const { result } = await squareClient.ordersApi.searchOrders({
            locationIds: [process.env.SQUARE_LOCATION_ID],
            query: {
                filter: {
                    customerFilter: {
                        customerIds: [customerId]
                    },
                    stateFilter: {
                        states: ['COMPLETED', 'CANCELED']
                    },
                    dateTimeFilter: {
                        createdAt: {
                            startAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
                        }
                    }
                },
                sort: {
                    sortField: 'CREATED_AT',
                    sortOrder: 'DESC'
                }
            },
            limit: 50
        });

        const orders = (result.orders || []).map(order => ({
            id: order.id,
            locationId: order.locationId,
            createdAt: order.createdAt,
            updatedAt: order.updatedAt,
            state: order.state,
            totalMoney: {
                amount: Number(order.totalMoney.amount),
                currency: order.totalMoney.currency
            },
            lineItems: order.lineItems?.map(item => ({
                uid: item.uid,
                name: item.name,
                quantity: item.quantity,
                basePriceMoney: item.basePriceMoney ? {
                    amount: Number(item.basePriceMoney.amount),
                    currency: item.basePriceMoney.currency
                } : null
            })),
            fulfillments: order.fulfillments
        }));

        res.json(orders);
    } catch (error) {
        console.error('Error fetching past orders:', error);
        res.status(500).json({
            error: 'Failed to fetch past orders',
            details: error.message
        });
    }
});

app.get('/api/available-pickup-times', async (req, res) => {
    try {
        const now = moment().tz(LOCATION_TIMEZONE);
        const maxDaysAhead = 14;

        const locationResult = await squareClient.locationsApi.retrieveLocation(process.env.SQUARE_LOCATION_ID);
        const businessHours = locationResult.result.location.businessHours?.periods || [];

        if (businessHours.length === 0) {
            return res.json({ pickupTimes: [], metadata: { error: 'No business hours' } });
        }

        const { orderTimestamps } = await buildSharedTimeline(
            squareClient,
            process.env.SQUARE_LOCATION_ID,
            businessHours
        );

        let currentSlot = now.clone().add(MIN_PREP_TIME_MINUTES, 'minutes');
        const roundedMinute = Math.ceil(currentSlot.minute() / SLOT_INTERVAL_MINUTES) * SLOT_INTERVAL_MINUTES;
        currentSlot.minute(roundedMinute).second(0).millisecond(0);

        const availableSlots = [];
        const endDate = now.clone().add(maxDaysAhead, 'days');
        let iterations = 0;
        const maxIterations = 2000;

        while (currentSlot.isBefore(endDate) && availableSlots.length < 200 && iterations < maxIterations) {
            iterations++;

            const dayOfWeek = currentSlot.format('ddd').toUpperCase();
            const currentMinutes = currentSlot.hour() * 60 + currentSlot.minute();
            const dayPeriods = businessHours.filter(period => period.dayOfWeek === dayOfWeek);

            if (dayPeriods.length > 0) {
                for (const period of dayPeriods) {
                    const [startHour, startMin] = period.startLocalTime.split(':').map(Number);
                    const [endHour, endMin] = period.endLocalTime.split(':').map(Number);
                    const startMinutes = startHour * 60 + startMin;
                    const endMinutes = endHour * 60 + endMin;

                    if (currentMinutes >= startMinutes && currentMinutes < endMinutes) {
                        const minutesSinceOpening = currentMinutes - startMinutes;

                        if (minutesSinceOpening >= MIN_PREP_TIME_MINUTES) {
                            if (canBookSlot(currentSlot, orderTimestamps, MAX_ORDERS_PER_WINDOW)) {
                                availableSlots.push({ time: currentSlot.toISOString() });
                            }
                            break;
                        }
                    }
                }

                currentSlot.add(SLOT_INTERVAL_MINUTES, 'minutes');
            } else {
                currentSlot.add(1, 'day').startOf('day');
            }
        }

        res.json({
            pickupTimes: availableSlots.map(slot => slot.time),
            metadata: {
                totalSlots: availableSlots.length,
                maxOrdersPerWindow: MAX_ORDERS_PER_WINDOW,
                intervalMinutes: SLOT_INTERVAL_MINUTES,
                prepTimeMinutes: MIN_PREP_TIME_MINUTES
            }
        });

    } catch (error) {
        console.error('❌ Error:', error);
        res.status(500).json({ error: 'Failed to generate pickup times', details: error.message });
    }
});

app.get('/api/debug-timeline', async (req, res) => {
    try {
        const locationResult = await squareClient.locationsApi.retrieveLocation(process.env.SQUARE_LOCATION_ID);
        const businessHours = locationResult.result.location.businessHours?.periods || [];

        const { orderTimestamps, auditLog, activeOrders } = await buildSharedTimeline(
            squareClient,
            process.env.SQUARE_LOCATION_ID,
            businessHours
        );

        const nextPickup = findNextAvailablePickupTime(businessHours, orderTimestamps);

        res.json({
            status: "SUCCESS",
            nextAvailablePickup: nextPickup ? nextPickup.format('ddd M/D h:mm A') : null,
            activeOrdersCount: activeOrders.length,
            activeOrders: activeOrders.map(o => ({
                id: o.id.substring(0, 8),
                customer: o.customerName,
                scheduleType: o.scheduleType,
                pickupTime: o.pickupTime.format('ddd M/D h:mm A'),
                state: o.state,
                items: o.items
            })),
            auditLog: auditLog
        });

    } catch (error) {
        console.error('❌ Debug Error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/debug-orders', async (req, res) => {
    try {
        const futureDate = moment().add(7, 'days').toDate();
        const allOrdersResult = await squareClient.ordersApi.searchOrders({
            locationIds: [process.env.SQUARE_LOCATION_ID],
            query: {
                filter: {
                    dateTimeFilter: {
                        createdAt: {
                            startAt: moment().subtract(1, 'day').toISOString(),
                            endAt: futureDate.toISOString()
                        }
                    }
                }
            },
            limit: 100
        });

        const orderDetails = [];
        if (allOrdersResult.result.orders) {
            allOrdersResult.result.orders.forEach(order => {
                const detail = {
                    id: order.id.substring(0, 12),
                    state: order.state,
                    createdAt: order.createdAt,
                    fulfillments: []
                };

                if (order.fulfillments) {
                    order.fulfillments.forEach(f => {
                        const fDetail = {
                            type: f.type,
                            state: f.state
                        };
                        if (f.pickupDetails) {
                            fDetail.pickupDetails = {
                                scheduleType: f.pickupDetails.scheduleType,
                                pickupAt: f.pickupDetails.pickupAt
                            };
                            if (f.pickupDetails.pickupAt) {
                                fDetail.pickupDetails.pickupAtFormatted = moment(f.pickupDetails.pickupAt).tz(LOCATION_TIMEZONE).format('ddd M/D h:mm A');
                            }
                        }
                        detail.fulfillments.push(fDetail);
                    });
                }
                orderDetails.push(detail);
            });
        }

        res.json({
            totalOrders: allOrdersResult.result.orders?.length || 0,
            orders: orderDetails,
            searchCriteria: {
                locationId: process.env.SQUARE_LOCATION_ID,
                startDate: moment().subtract(1, 'day').format('M/D/YYYY h:mm A'),
                endDate: moment().add(7, 'days').format('M/D/YYYY h:mm A')
            }
        });

    } catch (error) {
        console.error('❌ Error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/calculate-immediate-pickup', async (req, res) => {
    try {
        const locationResult = await squareClient.locationsApi.retrieveLocation(process.env.SQUARE_LOCATION_ID);
        const businessHours = locationResult.result.location.businessHours?.periods || [];

        if (businessHours.length === 0) {
            return res.status(400).json({ error: 'Store is currently closed' });
        }

        const { orderTimestamps } = await buildSharedTimeline(
            squareClient,
            process.env.SQUARE_LOCATION_ID,
            businessHours
        );

        const nextPickup = findNextAvailablePickupTime(businessHours, orderTimestamps);

        if (nextPickup) {
            return res.json({
                readyTime: nextPickup.toISOString(),
                prepTimeMinutes: MIN_PREP_TIME_MINUTES,
                slotInterval: SLOT_INTERVAL_MINUTES
            });
        }

        return res.status(400).json({ error: 'No available pickup times' });

    } catch (error) {
        console.error('❌ Error:', error);
        return res.status(500).json({ error: 'Failed to calculate pickup time', details: error.message });
    }
});

// CALCULATE DELIVERY TIME AND CHECK AVAILABILITY
app.get('/api/delivery-availability', async (req, res) => {
    try {
        const now = moment().tz(LOCATION_TIMEZONE);

        const deliveryEnabled = process.env.DELIVERY_ENABLED === 'true';
        const deliveryFee = parseFloat(process.env.DELIVERY_FEE) || 5.00;
        const minPrepTimeMinutes = parseInt(process.env.MIN_PREP_TIME_MINUTES) || MIN_PREP_TIME_MINUTES;
        const deliveryMinTime = parseInt(process.env.DELIVERY_MIN_TIME) || 5;
        const deliveryMaxTime = parseInt(process.env.DELIVERY_MAX_TIME) || 15;

        if (!deliveryEnabled) {
            return res.json({
                available: false,
                reason: 'Delivery is not currently available'
            });
        }

        const locationResult = await squareClient.locationsApi.retrieveLocation(
            process.env.SQUARE_LOCATION_ID
        );

        const location = locationResult.result.location;
        const businessHours = location.businessHours?.periods || [];

        if (businessHours.length === 0) {
            return res.json({
                available: false,
                reason: 'Store is currently closed'
            });
        }

        const dayOfWeek = now.format('ddd').toUpperCase();
        const currentMinutes = now.hour() * 60 + now.minute();

        const dayPeriods = businessHours.filter(period => period.dayOfWeek === dayOfWeek);
        let isOpen = false;

        for (const period of dayPeriods) {
            const [startHour, startMin] = period.startLocalTime.split(':').map(Number);
            const [endHour, endMin] = period.endLocalTime.split(':').map(Number);

            const startMinutes = startHour * 60 + startMin;
            const endMinutes = endHour * 60 + endMin;

            if (currentMinutes >= startMinutes && currentMinutes < endMinutes) {
                isOpen = true;
                break;
            }
        }

        if (!isOpen) {
            return res.json({
                available: false,
                reason: 'Store is not currently open for delivery'
            });
        }

        const totalMinTime = minPrepTimeMinutes + deliveryMinTime;
        const totalMaxTime = minPrepTimeMinutes + deliveryMaxTime;

        const deliveryStart = now.clone().add(totalMinTime, 'minutes');
        const deliveryEnd = now.clone().add(totalMaxTime, 'minutes');

        res.json({
            available: true,
            deliveryFee: deliveryFee,
            estimatedMinutes: {
                min: totalMinTime,
                max: totalMaxTime
            },
            deliveryStart: deliveryStart.toISOString(),
            deliveryEnd: deliveryEnd.toISOString(),
            deliveryFeeFormatted: `$${deliveryFee.toFixed(2)}`
        });

    } catch (error) {
        console.error('❌ Error checking delivery availability:', error);
        res.status(500).json({
            available: false,
            reason: 'Failed to check delivery availability',
            details: error.message
        });
    }
});

// TEST: Check what fulfillment options Square provides
app.get('/api/test-square-fulfillment', async (req, res) => {
    try {
        const locationResult = await squareClient.locationsApi.retrieveLocation(
            process.env.SQUARE_LOCATION_ID
        );
        const location = locationResult.result.location;

        res.json({
            locationId: location.id,
            name: location.name,
            capabilities: location.capabilities,
            status: location.status,
            businessHours: location.businessHours,
            allFields: Object.keys(location)
        });
    } catch (error) {
        console.error('❌ Error:', error);
        res.status(500).json({
            error: 'Failed to check location',
            details: error.message
        });
    }
});

// PAYMENT PROCESSING ENDPOINT
app.post('/api/process-payment', async (req, res) => {
    try {
        const {
            nonce,
            amount,
            customerId,
            customerEmail,
            customerName,
            customerPhone,
            pickupAt,
            discountCode,
            items,
            fulfillmentType,
            deliveryAddress,
            deliveryInstructions
        } = req.body;

        if (!nonce || amount === undefined || amount === null || !customerId || !items || items.length === 0) {
            return res.status(400).json({ error: 'Missing required payment fields' });
        }

        const { randomUUID } = require('crypto');
        const orderIdempotencyKey = randomUUID();
        const paymentIdempotencyKey = randomUUID();

        let discountCatalogId = null;
        if (discountCode) {
            try {
                const discountResult = await squareClient.catalogApi.searchCatalogObjects({
                    objectTypes: ['DISCOUNT'],
                    query: {
                        textQuery: {
                            keywords: [discountCode.toUpperCase()]
                        }
                    }
                });

                if (discountResult.result.objects && discountResult.result.objects.length > 0) {
                    discountCatalogId = discountResult.result.objects[0].id;
                }
            } catch (discountError) {
                console.warn('⚠️  Could not apply discount:', discountError.message);
            }
        }

        const lineItems = items.map(item => {
            const catalogId = item.variationId || item.catalogObjectId;
            const lineItem = {
                catalogObjectId: catalogId,
                quantity: String(item.quantity)
            };

            if (item.modifiers && item.modifiers.length > 0) {
                lineItem.modifiers = item.modifiers.map(mod => ({
                    catalogObjectId: mod.id,
                    quantity: String(mod.quantity || 1)
                }));
            }

            return lineItem;
        });

        let fulfillments = undefined;

        if (fulfillmentType === 'delivery') {
            fulfillments = [{
                type: 'DELIVERY',
                state: 'PROPOSED',
                deliveryDetails: {
                    scheduleType: 'ASAP',
                    recipient: {
                        customerId: customerId,
                        displayName: customerName || 'Customer',
                        phoneNumber: customerPhone,
                        address: {
                            addressLine1: deliveryAddress?.street,
                            addressLine2: deliveryAddress?.apt || undefined,
                            locality: deliveryAddress?.city,
                            administrativeDistrictLevel1: deliveryAddress?.state,
                            postalCode: deliveryAddress?.zip
                        }
                    },
                    note: deliveryInstructions || undefined
                }
            }];
        } else if (pickupAt) {
            fulfillments = [{
                type: 'PICKUP',
                state: 'PROPOSED',
                pickupDetails: {
                    scheduleType: 'SCHEDULED',
                    pickupAt: pickupAt,
                    recipient: {
                        customerId: customerId
                    }
                }
            }];
        }

        const orderRequest = {
            idempotencyKey: orderIdempotencyKey,
            order: {
                locationId: process.env.SQUARE_LOCATION_ID,
                customerId: customerId,
                lineItems: lineItems,
                discounts: discountCatalogId ? [{
                    catalogObjectId: discountCatalogId,
                    scope: 'ORDER'
                }] : undefined,
                fulfillments: fulfillments
            }
        };

        const { result: orderResult } = await squareClient.ordersApi.createOrder(orderRequest);
        const orderTotal = Number(orderResult.order.totalMoney.amount);

        if (orderTotal === 0) {
            try {
                const payOrderResult = await squareClient.ordersApi.payOrder(orderResult.order.id, {
                    idempotencyKey: paymentIdempotencyKey,
                    orderVersion: orderResult.order.version
                });

                return res.json({
                    success: true,
                    orderId: payOrderResult.result.order.id,
                    paymentId: null,
                    totalMoney: payOrderResult.result.order.totalMoney,
                    isFreeOrder: true
                });
            } catch (payError) {
                return res.json({
                    success: true,
                    orderId: orderResult.order.id,
                    paymentId: null,
                    totalMoney: orderResult.order.totalMoney,
                    isFreeOrder: true,
                    warning: 'Order created but not marked as complete'
                });
            }
        }

        const paymentRequest = {
            idempotencyKey: paymentIdempotencyKey,
            sourceId: nonce,
            amountMoney: {
                amount: BigInt(orderTotal),
                currency: 'USD'
            },
            customerId: customerId,
            orderId: orderResult.order.id
        };

        const { result: paymentResult } = await squareClient.paymentsApi.createPayment(paymentRequest);

        res.json({
            success: true,
            orderId: orderResult.order.id,
            paymentId: paymentResult.payment.id,
            totalMoney: orderResult.order.totalMoney,
            isFreeOrder: false
        });

    } catch (error) {
        console.error('❌ Payment processing error:', error.message);
        res.status(500).json({
            error: 'Payment failed',
            details: error.message,
            squareErrors: error.errors || []
        });
    }
});

// ==========================================
// POS -> HOME AUTO-PRINTER WEBHOOK
// ==========================================
const processedPosOrders = new Set();

app.post('/api/webhooks/square', async (req, res) => {
    res.status(200).send('OK');

    try {
        const event = req.body;
        console.log(`🔔 Webhook received: ${event.type}`);

        if (event.type !== 'payment.updated' && event.type !== 'payment.created') {
            return;
        }

        const payment = event.data?.object?.payment;
        console.log(`💳 Payment status: ${payment?.status} | Order ID: ${payment?.order_id}`);

        if (!payment || payment.status !== 'COMPLETED' || !payment.order_id) {
            return;
        }

        const orderId = payment.order_id;
        if (processedPosOrders.has(orderId)) return;
        processedPosOrders.add(orderId);

        const { result: { order } } = await squareClient.ordersApi.retrieveOrder(orderId);
        if (!order || !order.lineItems || order.lineItems.length === 0) return;

        const squareProduct = payment.application_details?.square_product;
        if (!['SQUARE_POS', 'RESTAURANTS'].includes(squareProduct) || order.referenceId === 'POS_BAKE_TICKET') {
            console.log(`⏭️ Skipping: not an in-person POS order (${squareProduct})`);
            return;
        }

        const hasActiveFulfillment = (order.fulfillments || []).some(
            f => f.state === 'PROPOSED' || f.state === 'RESERVED'
        );
        const shouldPrint = order.state === 'OPEN' && hasActiveFulfillment;

        console.log(`🍽️ Order state: ${order.state} | Active fulfillment: ${hasActiveFulfillment} | Print? ${shouldPrint}`);

        if (!shouldPrint) {
            console.log(`⏭️ Skipping order ${orderId}: untracked Trailer/register sale`);
            return;
        }

        let recipient = { displayName: 'WALK-UP POS ORDER' };
        const customerId = order.customerId || payment.customer_id;

        if (customerId) {
            try {
                const { result: { customer } } = await squareClient.customersApi.retrieveCustomer(customerId);
                if (customer) {
                    const fullName = [customer.givenName, customer.familyName].filter(Boolean).join(' ');
                    recipient = {
                        customerId: customer.id,
                        displayName: fullName || 'WALK-UP POS ORDER',
                        phoneNumber: customer.phoneNumber || undefined
                    };
                }
            } catch (custErr) {
                console.warn('⚠️ Could not fetch customer details:', custErr.message);
            }
        }

        const ticketItems = order.lineItems.map(item => {
            const label = item.variationName && item.variationName !== 'Regular'
                ? `${item.name} (${item.variationName})`
                : item.name;

            const modNotes = (item.modifiers || []).map(m => m.name).join(', ');
            const fullNote = [modNotes, item.note].filter(Boolean).join(' | ');

            return {
                name: label,
                quantity: item.quantity,
                note: fullNote || undefined,
                basePriceMoney: { amount: BigInt(0), currency: 'USD' }
            };
        });

        const { randomUUID } = require('crypto');

        const { result: { order: bakeTicket } } = await squareClient.ordersApi.createOrder({
            idempotencyKey: randomUUID(),
            order: {
                locationId: process.env.SQUARE_LOCATION_ID,
                referenceId: 'POS_BAKE_TICKET',
                lineItems: ticketItems,
                fulfillments: [{
                    type: 'PICKUP',
                    state: 'PROPOSED',
                    pickupDetails: {
                        scheduleType: 'ASAP',
                        prepTimeDuration: 'PT35M',
                        note: 'IN-STORE WALK-UP ORDER (ALREADY PAID)',
                        recipient: recipient
                    }
                }]
            }
        });

        const { result: { order: paidTicket } } = await squareClient.ordersApi.payOrder(bakeTicket.id, {
            idempotencyKey: randomUUID(),
            orderVersion: bakeTicket.version,
            paymentIds: []
        });

        console.log(`🍪 Sent POS order ${orderId} to home printer as bake ticket ${paidTicket.id} (Recipient: ${recipient.displayName})`);

        const fulfillmentUid = paidTicket.fulfillments?.[0]?.uid;
        if (fulfillmentUid) {
            setTimeout(async () => {
                try {
                    await squareClient.ordersApi.updateOrder(paidTicket.id, {
                        idempotencyKey: randomUUID(),
                        order: {
                            locationId: process.env.SQUARE_LOCATION_ID,
                            version: paidTicket.version,
                            state: 'COMPLETED',
                            fulfillments: [{
                                uid: fulfillmentUid,
                                state: 'COMPLETED'
                            }]
                        }
                    });
                    console.log(`✅ Auto-completed duplicate bake ticket ${paidTicket.id}`);
                } catch (closeErr) {
                    console.error(`⚠️ Could not auto-complete bake ticket ${paidTicket.id}:`, closeErr.message);
                }
            }, 15000);
        }
    } catch (error) {
        console.error('❌ Square webhook error:', error.message, error.errors || '');
    }
});

// START SERVER
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cookie Runner backend is live on http://localhost:${PORT}`);
});