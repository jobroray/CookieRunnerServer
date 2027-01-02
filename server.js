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

const TRAILER_LOCATION_ID = process.env.TRAILER_LOCATION_ID || 'L66D1K7RT0XMF';
const LOW_STOCK_THRESHOLD = 3;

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

// ==========================================
// TRAILER STOCK HELPER (SHARED BY /trailer & /api/trailer-stock)
// ==========================================
async function getTrailerStockData() {
    const locationId = TRAILER_LOCATION_ID;

    const allCatalogObjects = [];
    let catalogCursor = undefined;
    do {
        const catalogRes = await squareClient.catalogApi.listCatalog(catalogCursor, 'ITEM,CATEGORY,IMAGE');
        if (catalogRes.result.objects) {
            allCatalogObjects.push(...catalogRes.result.objects);
        }
        catalogCursor = catalogRes.result.cursor;
    } while (catalogCursor);

    const imageMap = {};
    allCatalogObjects.forEach(obj => {
        if (obj.type === 'IMAGE' && obj.imageData?.url) {
            imageMap[obj.id] = obj.imageData.url;
        }
    });

    const countMap = {};
    const updatedAtMap = {};
    let invCursor = undefined;
    do {
        const invRes = await squareClient.inventoryApi.batchRetrieveInventoryCounts({
            locationIds: [locationId],
            states: ['IN_STOCK'],
            cursor: invCursor
        });
        (invRes.result.counts || []).forEach(c => {
            countMap[c.catalogObjectId] = Number(c.quantity) || 0;
            if (c.calculatedAt) {
                updatedAtMap[c.catalogObjectId] = c.calculatedAt;
            }
        });
        invCursor = invRes.result.cursor;
    } while (invCursor);

    const nowMs = Date.now();
    const ONE_HOUR_MS = 60 * 60 * 1000;
    const todayDate = moment().tz(LOCATION_TIMEZONE).format('YYYY-MM-DD');

    const items = [];

    allCatalogObjects.forEach(obj => {
        if (obj.type !== 'ITEM' || !obj.itemData?.name) return;

        const isPresentAtLocation =
            (obj.presentAtAllLocations && !(obj.absentAtLocationIds || []).includes(locationId)) ||
            (obj.presentAtLocationIds || []).includes(locationId);
        if (!isPresentAtLocation) return;

        const itemName = obj.itemData.name
            .trim()
            .replace(/\s+pos$/i, '')
            .replace(/\s+cookie$/i, '')
            .trim();
        const description = (obj.itemData.description || '').trim();
        const imageId = obj.itemData.imageIds?.[0];
        const imageUrl = imageId ? imageMap[imageId] : null;

        (obj.itemData.variations || []).forEach(v => {
            const locOverride = (v.itemVariationData?.locationOverrides || []).find(o => o.locationId === locationId);
            const isTracked = locOverride?.trackInventory !== undefined
                ? locOverride.trackInventory === true
                : v.itemVariationData?.trackInventory === true;
            if (!isTracked) return;

            const vName = v.itemVariationData?.name;
            const displayName = (vName && vName !== 'Regular') ? `${itemName} (${vName})` : itemName;
            const isSoldOut = locOverride?.soldOut === true;
            const hasCount = countMap[v.id] !== undefined;
            const qty = isSoldOut ? 0 : (hasCount ? Math.max(0, countMap[v.id]) : 0);

            let stockStatus = 'in_stock';
            if (qty <= 0) {
                stockStatus = 'out_of_stock';
            } else if (qty <= LOW_STOCK_THRESHOLD) {
                stockStatus = 'low_stock';
            }

            const soldOutAt = (qty <= 0 && updatedAtMap[v.id]) ? updatedAtMap[v.id] : null;
            const isRecentlySoldOut = Boolean(
                qty <= 0 &&
                soldOutAt &&
                (nowMs - new Date(soldOutAt).getTime()) <= ONE_HOUR_MS
            );
            const soldOutToday = Boolean(
                qty <= 0 &&
                soldOutAt &&
                moment(soldOutAt).tz(LOCATION_TIMEZONE).format('YYYY-MM-DD') === todayDate
            );

            items.push({
                id: v.id,
                name: displayName,
                description,
                imageUrl,
                qty,
                isSoldOut: qty <= 0,
                isRecentlySoldOut,
                soldOutToday,
                soldOutAt,
                stockStatus
            });
        });
    });

    items.sort((a, b) => (b.qty - a.qty) || a.name.localeCompare(b.name));

    const totalInTrailer = items.reduce((sum, item) => sum + item.qty, 0);
    const inStockCount = items.filter(i => i.stockStatus === 'in_stock').length;
    const lowStockCount = items.filter(i => i.stockStatus === 'low_stock').length;
    const outOfStockCount = items.filter(i => i.stockStatus === 'out_of_stock').length;

    return {
        locationId,
        updatedAt: new Date().toISOString(),
        lowStockThreshold: LOW_STOCK_THRESHOLD,
        summary: {
            totalInTrailer,
            inStockCount,
            lowStockCount,
            outOfStockCount,
            totalItems: items.length
        },
        items
    };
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
// TRAILER STOCK JSON API (FOR WEB & TESTFLIGHT APP)
// ==========================================
app.get('/api/trailer-stock', async (req, res) => {
    try {
        const data = await getTrailerStockData();
        res.json(data);
    } catch (error) {
        console.error('❌ Trailer Stock API Error:', error);
        res.status(500).json({ error: 'Failed to fetch trailer stock', details: error.message });
    }
});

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
app.get('/orders', async (req, res) => {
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
                <a href="/trailer" class="btn btn-secondary">Trailer & Baker</a>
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
            <a href="/api/cookie-status">Cookie JSON</a> •
            <a href="/api/trailer-stock">Trailer JSON</a>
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
// COMBINED TRAILER STOCK + BAKER HUB (/trailer)
// ==========================================
app.get(['/', '/trailer'], async (req, res) => {
    try {
        const [trailerData, boardState, squareExtras] = await Promise.all([
            getTrailerStockData(),
            loadBoardState(),
            getSquareCatalogExtras()
        ]);

        if (req.query.debug === '1') {
            return res.json(trailerData);
        }

        const cookies = mergeCookiesFromState(boardState);
        const now = moment().tz(LOCATION_TIMEZONE);

        const safeTrailerJson = JSON.stringify(trailerData).replace(/</g, '\\u003c');
        const safeCookiesJson = JSON.stringify(cookies).replace(/</g, '\\u003c');
        const safeSquareExtrasJson = JSON.stringify(squareExtras).replace(/</g, '\\u003c');

        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <title>Cookie Runner • Staff Hub</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Fredoka:wght@500;600;700&display=swap" rel="stylesheet" />
    <style>
        * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
        body {
            font-family: 'Fredoka', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: #f8f9fa;
            color: #1f2937;
            margin: 0;
            padding: 0 0 48px 0;
        }

        /* Header */
        .top-bar {
            background: #c8232c;
            color: #ffffff;
            padding: 16px 18px 14px 18px;
            display: flex;
            justify-content: space-between;
            align-items: center;
            box-shadow: 0 3px 10px rgba(0,0,0,0.12);
            position: sticky;
            top: 0;
            z-index: 50;
        }
        .brand {
            font-size: 1.25rem;
            font-weight: 700;
            letter-spacing: 0.01em;
            margin: 0;
        }
        .refresh-btn {
            background: rgba(255,255,255,0.22);
            color: #ffffff;
            border: none;
            padding: 7px 14px;
            border-radius: 999px;
            font-family: inherit;
            font-size: 0.88rem;
            font-weight: 600;
            cursor: pointer;
        }
        .refresh-btn:active { background: rgba(255,255,255,0.35); }

        .container {
            max-width: 560px;
            margin: 0 auto;
            padding: 14px 16px 0 16px;
        }

        /* Segmented Tab Switcher */
        .tab-bar {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 6px;
            background: #e5e7eb;
            padding: 5px;
            border-radius: 16px;
            margin-bottom: 14px;
        }
        .tab-btn {
            border: none;
            background: transparent;
            color: #4b5563;
            font-family: inherit;
            font-size: 0.96rem;
            font-weight: 700;
            padding: 10px 12px;
            border-radius: 12px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 7px;
            transition: background 0.15s, color 0.15s;
        }
        .tab-btn.active {
            background: #ffffff;
            color: #c8232c;
            box-shadow: 0 2px 6px rgba(0,0,0,0.08);
        }
        .tab-badge {
            font-size: 0.76rem;
            font-weight: 700;
            padding: 2px 8px;
            border-radius: 999px;
            background: #fee2e2;
            color: #b91c1c;
        }
        .tab-badge.oven {
            background: #fef3c7;
            color: #92400e;
        }
        .tab-panel { display: none; }
        .tab-panel.active { display: block; }

        .updated-at {
            text-align: center;
            font-size: 0.8rem;
            color: #9ca3af;
            margin: 0 0 14px 0;
        }

        /* Summary Stats Grid */
        .stats-grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 10px;
            margin-bottom: 14px;
        }
        .stat-card.total {
            grid-column: 1 / -1;
            display: flex;
            align-items: baseline;
            justify-content: center;
            gap: 8px;
            padding: 14px 16px;
        }
        .stat-total-text {
            font-size: 1.05rem;
            font-weight: 700;
            color: #374151;
        }
        .stat-card.low,
        .stat-card.out {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
            padding: 12px 14px;
            text-align: left;
        }
        .stat-divider {
            width: 1.5px;
            height: 26px;
            background: #e5e7eb;
            flex-shrink: 0;
        }
        .stat-card.low .stat-label,
        .stat-card.out .stat-label {
            margin-top: 0;
            line-height: 1.2;
        }
        .stat-card {
            background: #ffffff;
            border-radius: 16px;
            padding: 12px 10px;
            text-align: center;
            box-shadow: 0 2px 8px rgba(0,0,0,0.05);
            border: 1px solid #f3f4f6;
        }
        .stat-card.total { border-top: 4px solid #c8232c; }
        .stat-card.low { border-top: 4px solid #d97706; }
        .stat-card.out { border-top: 4px solid #9ca3af; }
        .stat-card.kitchen-ready { border-top: 4px solid #16a34a; }
        .stat-card.kitchen-oven { border-top: 4px solid #d97706; }
        .stat-num {
            font-size: 1.6rem;
            font-weight: 700;
            line-height: 1.1;
            color: #111827;
        }
        .stat-card.low .stat-num { color: #b45309; }
        .stat-card.out .stat-num { color: #6b7280; }
        .stat-card.kitchen-ready .stat-num { color: #15803d; }
        .stat-card.kitchen-oven .stat-num { color: #b45309; }
        .stat-label {
            font-size: 0.74rem;
            font-weight: 600;
            color: #6b7280;
            text-transform: uppercase;
            letter-spacing: 0.03em;
            margin-top: 4px;
        }

        /* Filter Pills */
        .filter-row {
            display: flex;
            gap: 8px;
            overflow-x: auto;
            padding-bottom: 4px;
            margin-bottom: 14px;
            scrollbar-width: none;
        }
        .filter-row::-webkit-scrollbar { display: none; }
        .filter-pill {
            border: 1px solid #e5e7eb;
            background: #ffffff;
            color: #4b5563;
            font-family: inherit;
            font-size: 0.84rem;
            font-weight: 600;
            padding: 7px 13px;
            border-radius: 999px;
            cursor: pointer;
            white-space: nowrap;
        }
        .filter-pill.active {
            background: #1f2937;
            color: #ffffff;
            border-color: #1f2937;
        }

        /* Section Headers */
        .section-heading {
            font-size: 0.88rem;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.05em;
            color: #6b7280;
            margin: 18px 0 10px 4px;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        .section-heading.low-title { color: #b45309; }
        .section-heading.recent-out-title { color: #b91c1c; }
        .cookie-card.recent-sold-out {
            background: #fef2f2;
            color: #991b1b;
            box-shadow: none;
            border: 2px solid #fca5a5;
        }
        .pill-recent-out {
            background: #fee2e2;
            color: #b91c1c;
        }

        /* App-Style Cookie Cards */
        .cookie-card {
            position: relative;
            border-radius: 22px;
            padding: 18px 20px;
            margin-bottom: 14px;
            overflow: hidden;
            min-height: 132px;
            display: flex;
            align-items: center;
            box-shadow: 0 6px 18px rgba(0,0,0,0.08);
        }
        .cookie-card.in-stock {
            background: #c8232c;
            color: #ffffff;
        }
        .cookie-card.low-stock {
            background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
            color: #ffffff;
        }
        .cookie-card.sold-out {
            background: #eef0f2;
            color: #6b7280;
            box-shadow: none;
            border: 1px solid #e5e7eb;
        }
        .card-content {
            position: relative;
            z-index: 2;
            width: 100%;
        }
        .cookie-card.has-img .card-content {
            padding-right: 118px;
        }
        .stock-pill {
            display: inline-block;
            font-size: 0.96rem;
            font-weight: 700;
            padding: 4px 13px;
            border-radius: 999px;
            margin-bottom: 8px;
        }
        .pill-live {
            background: #ffffff;
            color: #b91c1c;
            box-shadow: 0 2px 6px rgba(0,0,0,0.12);
        }
        .pill-low {
            background: #ffffff;
            color: #b45309;
            box-shadow: 0 2px 6px rgba(0,0,0,0.12);
        }
        .pill-zero {
            background: #e5e7eb;
            color: #6b7280;
        }
        .cookie-title {
            font-size: 1.5rem;
            font-weight: 700;
            line-height: 1.15;
            margin: 0 0 6px 0;
        }
        .cookie-desc {
            font-size: 0.88rem;
            line-height: 1.35;
            margin: 0;
            opacity: 0.92;
            font-weight: 500;
        }
        .cookie-img {
            position: absolute;
            right: -28px;
            top: 50%;
            transform: translateY(-50%);
            width: 140px;
            height: 140px;
            object-fit: cover;
            object-position: center;
            border-radius: 50%;
            pointer-events: none;
            filter: drop-shadow(0 8px 14px rgba(0,0,0,0.25));
            z-index: 1;
        }
        .cookie-card.sold-out .cookie-img {
            opacity: 0.4;
            filter: grayscale(70%) drop-shadow(0 4px 8px rgba(0,0,0,0.1));
        }

        /* Baker Tab Styles */
        .kitchen-stats {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 10px;
            margin-bottom: 16px;
        }
        .board-card {
            background: #ffffff;
            border-radius: 18px;
            overflow: hidden;
            box-shadow: 0 2px 8px rgba(0,0,0,0.05);
            margin-bottom: 18px;
        }
        .board-table { width: 100%; border-collapse: collapse; }
        .board-table th, .board-table td {
            padding: 11px 14px;
            text-align: left;
            border-bottom: 1px solid #f3f4f6;
            font-size: 0.92rem;
        }
        .board-table th {
            background: #f9fafb;
            font-size: 0.74rem;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            color: #6b7280;
        }
        .board-table tr:last-child td { border-bottom: none; }
        .pill-green { background: #dcfce7; color: #166534; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-size: 0.82rem; }
        .pill-amber { background: #fef3c7; color: #92400e; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-size: 0.82rem; }
        .muted { color: #9ca3af; }

        .add-bar { display: flex; gap: 8px; margin-bottom: 12px; }
        .add-input {
            flex: 1;
            padding: 10px 14px;
            border-radius: 12px;
            border: 1px solid #d1d5db;
            background: #ffffff;
            font-family: inherit;
            font-size: 0.92rem;
            color: #111827;
        }
        .add-btn {
            background: #1f2937;
            color: #ffffff;
            border: none;
            padding: 10px 16px;
            border-radius: 12px;
            font-family: inherit;
            font-weight: 600;
            font-size: 0.88rem;
            cursor: pointer;
            white-space: nowrap;
        }

        .baker-list {
            background: #ffffff;
            border-radius: 18px;
            overflow: hidden;
            box-shadow: 0 2px 8px rgba(0,0,0,0.05);
        }
        .baker-item { border-bottom: 1px solid #f3f4f6; }
        .baker-item:last-child { border-bottom: none; }
        .baker-header {
            width: 100%;
            background: #ffffff;
            border: none;
            padding: 14px 16px;
            display: flex;
            justify-content: space-between;
            align-items: center;
            cursor: pointer;
            text-align: left;
            font-family: inherit;
        }
        .baker-header:active { background: #f9fafb; }
        .baker-title { font-weight: 700; font-size: 1rem; color: #111827; }
        .baker-meta { display: flex; align-items: center; gap: 6px; font-size: 0.84rem; }
        .chevron { color: #9ca3af; font-size: 0.78rem; margin-left: 4px; }
        .baker-body { padding: 6px 16px 16px 16px; background: #fafafa; border-top: 1px solid #f3f4f6; }
        .control-row { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; gap: 8px; flex-wrap: wrap; }
        .control-label { font-size: 0.88rem; color: #4b5563; font-weight: 600; }
        .stepper { display: flex; align-items: center; gap: 10px; }
        .step-btn {
            width: 40px;
            height: 40px;
            border-radius: 10px;
            border: 1px solid #d1d5db;
            background: #ffffff;
            font-family: inherit;
            font-size: 1.25rem;
            font-weight: 700;
            cursor: pointer;
            color: #111827;
        }
        .step-btn:active { background: #e5e7eb; }
        .step-val { font-size: 1.1rem; font-weight: 700; min-width: 28px; text-align: center; }
        .timer-row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
        .timer-btn {
            padding: 7px 11px;
            border-radius: 8px;
            border: 1px solid #d1d5db;
            background: #ffffff;
            font-family: inherit;
            font-size: 0.84rem;
            font-weight: 600;
            cursor: pointer;
            color: #374151;
        }
        .timer-btn:active { background: #e5e7eb; }
        .custom-min-input { width: 60px; padding: 7px; border-radius: 8px; border: 1px solid #d1d5db; font-family: inherit; font-size: 0.84rem; text-align: center; }
        .exact-time-input { padding: 6px 8px; border-radius: 8px; border: 1px solid #d1d5db; font-family: inherit; font-size: 0.84rem; background: #ffffff; color: #111827; }
        .out-btn {
            background: #16a34a;
            color: #ffffff;
            border: none;
            padding: 9px 14px;
            border-radius: 10px;
            font-family: inherit;
            font-weight: 600;
            font-size: 0.86rem;
            cursor: pointer;
        }
        .out-btn:disabled { background: #d1d5db; color: #6b7280; cursor: not-allowed; }
        .ready-tag { font-size: 0.84rem; color: #92400e; font-weight: 600; }
        .reset-btn {
            background: #ffffff;
            color: #b91c1c;
            border: 1px solid #fca5a5;
            padding: 5px 12px;
            border-radius: 999px;
            font-family: inherit;
            font-size: 0.78rem;
            font-weight: 600;
            cursor: pointer;
            text-transform: none;
            letter-spacing: 0;
        }
        .empty {
            background: #ffffff;
            border-radius: 16px;
            padding: 24px;
            text-align: center;
            color: #6b7280;
            font-size: 0.94rem;
            box-shadow: 0 2px 6px rgba(0,0,0,0.04);
        }
    </style>
</head>
<body>
    <div class="top-bar">
        <h1 class="brand">Cookie Runner</h1>
        <div style="display: flex; gap: 8px; align-items: center;">
            <button class="refresh-btn" id="sound-btn" onclick="toggleSound()">Sound: Off</button>
            <button class="refresh-btn" id="refresh-btn" onclick="refreshAll()">Refresh</button>
        </div>
    </div>

    <div class="container">
        <div class="tab-bar">
            <button class="tab-btn active" id="tab-btn-trailer" onclick="switchTab('trailer')">
                Trailer Stock <span class="tab-badge" id="badge-trailer-total">${trailerData.summary.totalInTrailer}</span>
            </button>
            <button class="tab-btn" id="tab-btn-baker" onclick="switchTab('baker')">
                Baker / Oven <span class="tab-badge oven" id="badge-oven-total">0</span>
            </button>
        </div>

        <div class="updated-at" id="updated-at">Updated ${now.format('h:mm A')} CT</div>

        <!-- TAB 1: TRAILER STOCK -->
        <div class="tab-panel active" id="panel-trailer">
            <div id="clock-card" style="background: #ffffff; border-radius: 18px; padding: 14px 16px; margin-bottom: 14px; box-shadow: 0 2px 8px rgba(0,0,0,0.05); border: 2px solid #e5e7eb; transition: background 0.2s, border-color 0.2s;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
                    <span style="font-size: 0.84rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #4b5563;">Website Trailer Status</span>
                    <span id="clock-status-pill" style="font-size: 0.78rem; font-weight: 700; padding: 4px 10px; border-radius: 999px; background: #e5e7eb; color: #4b5563;">Loading...</span>
                </div>
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px;">
                    <button id="clock-open-btn" style="padding: 12px; font-family: inherit; font-size: 0.95rem; font-weight: 700; border: 2px solid #d1d5db; border-radius: 12px; background: #ffffff; color: #6b7280; cursor: pointer;">
                        Open (Out Now)
                    </button>
                    <button id="clock-closed-btn" style="padding: 12px; font-family: inherit; font-size: 0.95rem; font-weight: 700; border: 2px solid #d1d5db; border-radius: 12px; background: #ffffff; color: #6b7280; cursor: pointer;">
                        Closed
                    </button>
                </div>
                <input id="clock-location" type="text" placeholder="Location (optional)" style="width: 100%; padding: 9px 12px; margin-bottom: 8px; border-radius: 10px; border: 1px solid #d1d5db; background: #ffffff; font-family: inherit; font-size: 0.92rem;" />
                <input id="clock-hours" type="text" placeholder="Hours (e.g. Until 7 PM)" style="width: 100%; padding: 9px 12px; margin-bottom: 8px; border-radius: 10px; border: 1px solid #d1d5db; background: #ffffff; font-family: inherit; font-size: 0.92rem;" />
                <input id="clock-message" type="text" placeholder="Custom message (overrides location/hours)" style="width: 100%; padding: 9px 12px; margin-bottom: 10px; border-radius: 10px; border: 1px solid #d1d5db; background: #ffffff; font-family: inherit; font-size: 0.92rem;" />
                <button id="clock-save-msg-btn" style="width: 100%; padding: 10px; font-family: inherit; font-size: 0.88rem; font-weight: 600; border: 1px solid #d1d5db; border-radius: 10px; background: #ffffff; color: #1f2937; cursor: pointer;">
                    Save Details
                </button>
            </div>
            <div class="stats-grid">
                <div class="stat-card total">
                    <span class="stat-num" id="stat-total">${trailerData.summary.totalInTrailer}</span>
                    <span class="stat-total-text" id="stat-total-label">Cookies in Stock (${trailerData.summary.inStockCount + trailerData.summary.lowStockCount} flavors)</span>
                </div>
                <div class="stat-card low">
                    <div class="stat-num" id="stat-low">${trailerData.summary.lowStockCount}</div>
                    <div class="stat-divider"></div>
                    <div class="stat-label">Flavors w/ Low Stock (≤${LOW_STOCK_THRESHOLD})</div>
                </div>
                <div class="stat-card out">
                    <div class="stat-num" id="stat-out">${trailerData.summary.outOfStockCount}</div>
                    <div class="stat-divider"></div>
                    <div class="stat-label">Flavors Sold Out</div>
                </div>
            </div>

            <div class="filter-row">
                <button class="filter-pill active" data-filter="all" onclick="setFilter('all')">All</button>
                <button class="filter-pill" data-filter="low_stock" onclick="setFilter('low_stock')">Low Stock</button>
                <button class="filter-pill" data-filter="in_stock" onclick="setFilter('in_stock')">In Stock</button>
                <button class="filter-pill" data-filter="out_of_stock" onclick="setFilter('out_of_stock')">Out of Stock</button>
            </div>

            <div id="trailer-cards"></div>
        </div>

        <!-- TAB 2: BAKER / OVEN -->
        <div class="tab-panel" id="panel-baker">
            <div class="kitchen-stats">
                <div class="stat-card kitchen-ready">
                    <div class="stat-num" id="kitchen-on-hand">0</div>
                    <div class="stat-label">Kitchen On Hand</div>
                </div>
                <div class="stat-card kitchen-oven">
                    <div class="stat-num" id="kitchen-in-oven">0</div>
                    <div class="stat-label">In Oven Now</div>
                </div>
            </div>

            <div class="section-heading">Kitchen & Oven Board</div>
            <div id="cookie-summary"></div>

            <div class="section-heading">
                <span>Baker Controls</span>
                <button class="reset-btn" onclick="resetAllCookies()">Reset All</button>
            </div>

            <div class="add-bar">
                <input id="square-search" class="add-input" list="square-cookies-list" placeholder="Add cookie from Square..." />
                <datalist id="square-cookies-list"></datalist>
                <button class="add-btn" onclick="addCookieFromBar()">+ Add</button>
            </div>

            <div id="baker-list" class="baker-list"></div>
        </div>
    </div>

    <script>
        let trailerData = ${safeTrailerJson};
        let cookies = ${safeCookiesJson};
        const squareExtras = ${safeSquareExtrasJson};
        let activeTab = 'trailer';
        let activeFilter = 'all';
        let expandedId = null;

        function escapeHtml(str) {
            return String(str || '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        }

        function switchTab(tab) {
            activeTab = tab;
            document.getElementById('tab-btn-trailer').classList.toggle('active', tab === 'trailer');
            document.getElementById('tab-btn-baker').classList.toggle('active', tab === 'baker');
            document.getElementById('panel-trailer').classList.toggle('active', tab === 'trailer');
            document.getElementById('panel-baker').classList.toggle('active', tab === 'baker');
            if (history.replaceState) {
                history.replaceState(null, '', '#' + tab);
            }
        }

        function setFilter(filter) {
            activeFilter = filter;
            document.querySelectorAll('.filter-pill').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.filter === filter);
            });
            renderTrailer();
        }

        function formatTimeAgo(iso) {
            const totalMins = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
            if (totalMins < 60) return totalMins + 'm ago';
            const hrs = Math.floor(totalMins / 60);
            const mins = totalMins % 60;
            return mins > 0 ? hrs + 'h ' + mins + 'm ago' : hrs + 'h ago';
        }

        function buildCookieCardHtml(item) {
            let cardClass = 'in-stock';
            let pillClass = 'pill-live';
            let stockLabel = item.qty + ' in stock';

            if (item.stockStatus === 'low_stock') {
                cardClass = 'low-stock';
                pillClass = 'pill-low';
                stockLabel = 'Low • ' + item.qty + ' left';
            } else if (item.stockStatus === 'out_of_stock' && item.isRecentlySoldOut) {
                cardClass = 'sold-out recent-sold-out';
                pillClass = 'pill-recent-out';
                stockLabel = 'Sold Out • ' + formatTimeAgo(item.soldOutAt);
            } else if (item.stockStatus === 'out_of_stock' && item.soldOutToday) {
                cardClass = 'sold-out';
                pillClass = 'pill-zero';
                stockLabel = 'Sold Out • ' + formatTimeAgo(item.soldOutAt);
            } else if (item.stockStatus === 'out_of_stock') {
                cardClass = 'sold-out';
                pillClass = 'pill-zero';
                stockLabel = '0 • Sold Out';
            }

            const imgHtml = item.imageUrl
                ? '<img src="' + escapeHtml(item.imageUrl) + '" alt="' + escapeHtml(item.name) + '" class="cookie-img" loading="lazy" />'
                : '';
            const descHtml = item.description
                ? '<p class="cookie-desc">' + escapeHtml(item.description) + '</p>'
                : '';

            return (
                '<div class="cookie-card ' + cardClass + (item.imageUrl ? ' has-img' : '') + '">' +
                    '<div class="card-content">' +
                        '<div class="stock-pill ' + pillClass + '">' + stockLabel + '</div>' +
                        '<h2 class="cookie-title">' + escapeHtml(item.name) + '</h2>' +
                        descHtml +
                    '</div>' +
                    imgHtml +
                '</div>'
            );
        }

        function renderTrailer() {
            const summary = trailerData.summary || { totalInTrailer: 0, inStockCount: 0, lowStockCount: 0, outOfStockCount: 0 };
            const availableFlavors = (summary.inStockCount || 0) + (summary.lowStockCount || 0);
            document.getElementById('stat-total').textContent = summary.totalInTrailer;
            const totalLabelEl = document.getElementById('stat-total-label');
            if (totalLabelEl) {
                totalLabelEl.textContent = 'Cookies in Stock (' + availableFlavors + ' ' + (availableFlavors === 1 ? 'flavor' : 'flavors') + ')';
            }
            document.getElementById('stat-low').textContent = summary.lowStockCount;
            document.getElementById('stat-out').textContent = summary.outOfStockCount;
            document.getElementById('badge-trailer-total').textContent = summary.totalInTrailer;

            const container = document.getElementById('trailer-cards');
            const items = trailerData.items || [];

            if (items.length === 0) {
                container.innerHTML = '<div class="empty">No tracked items found at CR Go Trailer.</div>';
                return;
            }

            if (activeFilter !== 'all') {
                const filtered = items.filter(i => i.stockStatus === activeFilter);
                if (filtered.length === 0) {
                    container.innerHTML = '<div class="empty">No items in this category right now.</div>';
                    return;
                }
                container.innerHTML = filtered.map(buildCookieCardHtml).join('');
                return;
            }

            const recentOutItems = items
                .filter(i => i.stockStatus === 'out_of_stock' && i.isRecentlySoldOut)
                .sort((a, b) => new Date(b.soldOutAt) - new Date(a.soldOutAt));
            const lowItems = items.filter(i => i.stockStatus === 'low_stock');
            const inItems = items.filter(i => i.stockStatus === 'in_stock');
            const outItems = items
                .filter(i => i.stockStatus === 'out_of_stock' && !i.isRecentlySoldOut)
                .sort((a, b) => {
                    if (a.soldOutToday !== b.soldOutToday) return a.soldOutToday ? -1 : 1;
                    if (a.soldOutAt && b.soldOutAt) return new Date(b.soldOutAt) - new Date(a.soldOutAt);
                    return a.name.localeCompare(b.name);
                });

            let html = '';
            if (recentOutItems.length > 0) {
                html += '<div class="section-heading recent-out-title">Recently Sold Out (' + recentOutItems.length + ')</div>';
                html += recentOutItems.map(buildCookieCardHtml).join('');
            }
            if (lowItems.length > 0) {
                html += '<div class="section-heading low-title">Low Stock (' + lowItems.length + ')</div>';
                html += lowItems.map(buildCookieCardHtml).join('');
            }
            if (inItems.length > 0) {
                html += '<div class="section-heading">In Stock (' + inItems.length + ')</div>';
                html += inItems.map(buildCookieCardHtml).join('');
            }
            if (outItems.length > 0) {
                html += '<div class="section-heading">Out of Stock (' + outItems.length + ')</div>';
                html += outItems.map(buildCookieCardHtml).join('');
            }
            container.innerHTML = html;
        }

        function populateSquareDropdown() {
            const list = document.getElementById('square-cookies-list');
            list.innerHTML = squareExtras.map(item => '<option value="' + escapeHtml(item.name) + '"></option>').join('');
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

        function renderBakerSummary() {
            const totalOnHand = cookies.reduce((sum, c) => sum + (c.onHand || 0), 0);
            const totalInOven = cookies.reduce((sum, c) => sum + (c.inOven || 0), 0);

            document.getElementById('kitchen-on-hand').textContent = totalOnHand;
            document.getElementById('kitchen-in-oven').textContent = totalInOven;
            document.getElementById('badge-oven-total').textContent = totalInOven;

            const container = document.getElementById('cookie-summary');
            const active = cookies.filter(c => c.onHand > 0 || c.inOven > 0 || c.readyAt);

            if (active.length === 0) {
                container.innerHTML = '<div class="empty">Nothing on hand or in the oven yet. Tap a cookie below to update.</div>';
                return;
            }

            const rows = active.map(c => {
                const onHandHtml = c.onHand > 0 ? '<span class="pill-green">' + c.onHand + '</span>' : '<span class="muted">0</span>';
                const inOvenHtml = c.inOven > 0 ? '<span class="pill-amber">' + c.inOven + '</span>' : '<span class="muted">0</span>';
                const sentBtnHtml = c.onHand > 0
                    ? '<button style="background:#c8232c; color:#ffffff; border:none; padding:5px 10px; border-radius:8px; font-family:inherit; font-size:0.78rem; font-weight:700; cursor:pointer; white-space:nowrap;" onclick="sentToTrailer(\\'' + c.id + '\\')">Sent</button>'
                    : '<span class="muted">-</span>';
                return '<tr><td><strong>' + escapeHtml(c.name) + '</strong></td><td>' + onHandHtml + '</td><td>' + inOvenHtml + '</td><td>' + sentBtnHtml + '</td></tr>';
            }).join('');

            container.innerHTML =
                '<div class="board-card"><table class="board-table">' +
                '<thead><tr><th>Cookie</th><th>On Hand</th><th>In Oven</th><th>Sent to Trailer?</th></tr></thead>' +
                '<tbody>' + rows + '</tbody>' +
                '</table></div>';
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
                            '<span class="control-label">On Hand (Kitchen)</span>' +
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
                                '<span class="control-label">Exact Time</span>' +
                                '<input type="time" id="exact-time-' + c.id + '" class="exact-time-input" value="' + timeInputVal + '" />' +
                                '<button class="timer-btn" onclick="setExactTime(\\'' + c.id + '\\')">Set</button>' +
                                '<button class="timer-btn" onclick="clearTimer(\\'' + c.id + '\\')">Clear</button>' +
                            '</div>' +
                        '</div>' +
                        '<div class="control-row">' +
                            '<span class="ready-tag">' + readyText + '</span>' +
                            '<div style="display:flex; gap:8px; flex-wrap:wrap;">' +
                                '<button class="out-btn" style="' + (c.onHand > 0 ? 'background:#c8232c;' : '') + '" ' + (c.onHand === 0 ? 'disabled' : '') + ' onclick="sentToTrailer(\\'' + c.id + '\\')">Sent to Trailer</button>' +
                                '<button class="out-btn" ' + (c.inOven === 0 ? 'disabled' : '') + ' onclick="outOfOven(\\'' + c.id + '\\')">Out of Oven</button>' +
                            '</div>' +
                        '</div>' +
                    '</div>'
                ) : '';

                return (
                    '<div class="baker-item">' +
                        '<button class="baker-header" onclick="toggleCookie(\\'' + c.id + '\\')">' +
                            '<span class="baker-title">' + escapeHtml(c.name) + '</span>' +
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
                    if (data.addedId) expandedId = data.addedId;
                    renderBakerSummary();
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
            renderBakerSummary();
            renderBakerControls();
            saveUpdate({ id, [field]: nextVal });
        }

        function setTimer(id, minutes) {
            const item = cookies.find(c => c.id === id);
            if (!item) return;
            const readyAt = new Date(Date.now() + minutes * 60000).toISOString();
            item.readyAt = readyAt;
            renderBakerSummary();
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
            renderBakerSummary();
            renderBakerControls();
            saveUpdate({ id, readyAt });
        }

        function clearTimer(id) {
            const item = cookies.find(c => c.id === id);
            if (!item) return;
            item.readyAt = null;
            renderBakerSummary();
            renderBakerControls();
            saveUpdate({ id, readyAt: null });
        }

        function outOfOven(id) {
            const item = cookies.find(c => c.id === id);
            if (!item || item.inOven === 0) return;
            item.onHand += item.inOven;
            item.inOven = 0;
            item.readyAt = null;
            renderBakerSummary();
            renderBakerControls();
            saveUpdate({ id, action: 'outOfOven' });
        }

        function sentToTrailer(id) {
            const item = cookies.find(c => c.id === id);
            if (!item || item.onHand === 0) return;
            if (!confirm('Send ' + item.onHand + ' ' + item.name + ' to the trailer? (Clears Kitchen On Hand)')) return;
            item.onHand = 0;
            renderBakerSummary();
            renderBakerControls();
            saveUpdate({ id, onHand: 0 });
        }

        function resetAllCookies() {
            if (!confirm('Reset all Kitchen On Hand and In Oven counts to 0?')) return;
            expandedId = null;
            saveUpdate({ action: 'resetAll' });
        }

        let soundEnabled = false;
        let audioCtx = null;

        function getStockSignature(data) {
            return (data?.items || []).map(i => i.id + ':' + i.qty).sort().join('|');
        }

        function playPing() {
            if (!soundEnabled) return;
            try {
                if (!audioCtx) {
                    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
                    audioCtx = new AudioContextClass();
                }
                if (audioCtx.state === 'suspended') {
                    audioCtx.resume();
                }
                const now = audioCtx.currentTime;
                const pitchMult = Math.pow(2, 3 / 12); // +3 semitones
                const notes = [523.25, 659.25, 783.99, 1046.5, 1318.51];

                notes.forEach((freq, idx) => {
                    const start = now + idx * 0.065;
                    const osc = audioCtx.createOscillator();
                    const gain = audioCtx.createGain();
                    osc.type = 'sine';
                    osc.frequency.setValueAtTime(freq * pitchMult, start);
                    gain.gain.setValueAtTime(0.001, start);
                    gain.gain.linearRampToValueAtTime(0.2, start + 0.015);
                    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
                    osc.connect(gain);
                    gain.connect(audioCtx.destination);
                    osc.start(start);
                    osc.stop(start + 0.36);
                });
            } catch (err) {
                console.warn('Audio ping failed:', err);
            }
        }

        function toggleSound() {
            soundEnabled = !soundEnabled;
            const btn = document.getElementById('sound-btn');
            btn.textContent = soundEnabled ? 'Sound: On' : 'Sound: Off';
            btn.style.background = soundEnabled ? 'rgba(255,255,255,0.4)' : 'rgba(255,255,255,0.22)';
            if (soundEnabled) playPing();
        }

        async function refreshAll() {
            const btn = document.getElementById('refresh-btn');
            btn.textContent = 'Syncing...';
            try {
                const prevSig = getStockSignature(trailerData);
                const [tRes, cRes] = await Promise.all([
                    fetch('/api/trailer-stock'),
                    fetch('/api/cookie-status')
                ]);
                const tData = await tRes.json();
                const cData = await cRes.json();
                if (tData && tData.items) {
                    const nextSig = getStockSignature(tData);
                    trailerData = tData;
                    if (prevSig && nextSig !== prevSig) {
                        playPing();
                    }
                }
                if (cData && cData.cookies) cookies = cData.cookies;
                renderTrailer();
                renderBakerSummary();
                const isTypingInBaker = document.activeElement && document.activeElement.closest('#baker-list');
                if (!isTypingInBaker) {
                    renderBakerControls();
                }
                const nowStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
                document.getElementById('updated-at').textContent = 'Updated ' + nowStr;
            } catch (err) {
                console.warn('Refresh failed:', err);
            } finally {
                btn.textContent = 'Refresh';
            }
        }

        setInterval(refreshAll, 1 * 60 * 1000);

        // Website Trailer Open/Closed Toggle
        let trailerIsOpen = false;

        function renderClockUI() {
            const card = document.getElementById('clock-card');
            const pill = document.getElementById('clock-status-pill');
            const openBtn = document.getElementById('clock-open-btn');
            const closedBtn = document.getElementById('clock-closed-btn');
            if (!card || !pill || !openBtn || !closedBtn) return;

            if (trailerIsOpen) {
                card.style.background = '#f0fdf4';
                card.style.borderColor = '#16a34a';

                pill.textContent = '● LIVE: TRAILER OUT';
                pill.style.background = '#16a34a';
                pill.style.color = '#ffffff';

                openBtn.style.background = '#15803d';
                openBtn.style.color = '#ffffff';
                openBtn.style.borderColor = '#15803d';

                closedBtn.style.background = '#ffffff';
                closedBtn.style.color = '#6b7280';
                closedBtn.style.borderColor = '#d1d5db';
            } else {
                card.style.background = '#ffffff';
                card.style.borderColor = '#e5e7eb';

                pill.textContent = '● CLOSED';
                pill.style.background = '#e5e7eb';
                pill.style.color = '#4b5563';

                closedBtn.style.background = '#374151';
                closedBtn.style.color = '#ffffff';
                closedBtn.style.borderColor = '#374151';

                openBtn.style.background = '#ffffff';
                openBtn.style.color = '#6b7280';
                openBtn.style.borderColor = '#d1d5db';
            }
        }

        async function loadTrailerStatus() {
            try {
                const res = await fetch('/api/trailer-status');
                const data = await res.json();
                trailerIsOpen = Boolean(data.open);
                document.getElementById('clock-location').value = data.location || '';
                document.getElementById('clock-hours').value = data.hours || '';
                document.getElementById('clock-message').value = data.message || '';
                renderClockUI();
            } catch (err) {
                console.warn('Could not load trailer status:', err);
            }
        }

        async function saveTrailerStatus(nextOpen) {
            const openBtn = document.getElementById('clock-open-btn');
            const closedBtn = document.getElementById('clock-closed-btn');
            const saveMsgBtn = document.getElementById('clock-save-msg-btn');
            openBtn.disabled = true;
            closedBtn.disabled = true;
            saveMsgBtn.disabled = true;
            try {
                const res = await fetch('/api/trailer-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        open: nextOpen,
                        location: document.getElementById('clock-location').value,
                        hours: document.getElementById('clock-hours').value,
                        message: document.getElementById('clock-message').value
                    })
                });
                if (res.ok) {
                    trailerIsOpen = nextOpen;
                    renderClockUI();
                }
            } catch (err) {
                alert('Could not update trailer status.');
            } finally {
                openBtn.disabled = false;
                closedBtn.disabled = false;
                saveMsgBtn.disabled = false;
            }
        }

        document.getElementById('clock-open-btn').addEventListener('click', () => saveTrailerStatus(true));
        document.getElementById('clock-closed-btn').addEventListener('click', () => saveTrailerStatus(false));
        document.getElementById('clock-save-msg-btn').addEventListener('click', () => saveTrailerStatus(trailerIsOpen));
        loadTrailerStatus();

        // Init
        if (window.location.hash === '#baker') {
            switchTab('baker');
        }
        populateSquareDropdown();
        renderTrailer();
        renderBakerSummary();
        renderBakerControls();

        // Auto-move expired oven timers to On Hand every 15s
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
                        renderBakerSummary();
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
        console.error('❌ Trailer Hub Error:', error);
        res.status(500).send(`<h2>Trailer Hub Error</h2><p>${error.message}</p>`);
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
// ==========================================
// TRAILER OPEN / CLOSED STATUS (UPSTASH REDIS)
// ==========================================
const TRAILER_STATUS_KEY = 'cookie_runner_trailer_status';
let memoryTrailerStatus = { open: false, location: '', hours: '', message: '', updatedAt: null };

app.get('/api/trailer-status', async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    try {
        if (UPSTASH_URL && UPSTASH_TOKEN) {
            const response = await fetch(UPSTASH_URL, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${UPSTASH_TOKEN}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(['GET', TRAILER_STATUS_KEY])
            });
            const data = await response.json();
            if (data && data.result) {
                memoryTrailerStatus = JSON.parse(data.result);
            }
        }

        // Auto clock-out at midnight Central Time
        if (memoryTrailerStatus.open && memoryTrailerStatus.updatedAt) {
            const lastDate = moment(memoryTrailerStatus.updatedAt).tz(LOCATION_TIMEZONE).format('YYYY-MM-DD');
            const todayDate = moment().tz(LOCATION_TIMEZONE).format('YYYY-MM-DD');

            if (lastDate !== todayDate) {
                memoryTrailerStatus = {
                    ...memoryTrailerStatus,
                    open: false,
                    updatedAt: new Date().toISOString()
                };

                if (UPSTASH_URL && UPSTASH_TOKEN) {
                    await fetch(UPSTASH_URL, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${UPSTASH_TOKEN}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(['SET', TRAILER_STATUS_KEY, JSON.stringify(memoryTrailerStatus)])
                    });
                }
            }
        }

        res.json(memoryTrailerStatus);
    } catch (err) {
        console.error('❌ Error reading trailer status:', err);
        res.status(500).json({ error: 'Failed to load trailer status' });
    }
});

app.post('/api/trailer-status', async (req, res) => {
    try {
        const { open, location = '', hours = '', message = '', pin } = req.body;

        if (process.env.TRAILER_PIN && pin !== process.env.TRAILER_PIN) {
            return res.status(401).json({ error: 'Invalid PIN' });
        }

        const status = {
            open: Boolean(open),
            location: String(location).trim(),
            hours: String(hours).trim(),
            message: String(message).trim(),
            updatedAt: new Date().toISOString()
        };

        memoryTrailerStatus = status;

        if (UPSTASH_URL && UPSTASH_TOKEN) {
            await fetch(UPSTASH_URL, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${UPSTASH_TOKEN}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(['SET', TRAILER_STATUS_KEY, JSON.stringify(status)])
            });
        }

        res.json(status);
    } catch (err) {
        console.error('❌ Error saving trailer status:', err);
        res.status(500).json({ error: 'Failed to save trailer status' });
    }
});

// START SERVER
const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cookie Runner backend is live on http://localhost:${PORT}`);
});