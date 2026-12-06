// Pure-logic verification for the share card (no browser / API key needed).
// Run with: node scripts/verify-sharecard.mjs
import assert from 'node:assert/strict';
import {
    CARD_GRADIENTS,
    CARD_HEIGHT,
    CARD_WIDTH,
    categorizeWeather,
    fitTextToWidth,
    shareCardFileName,
} from '../lib/shareCard.ts';
import { convertTemp } from '../lib/temperature.ts';

// --- card geometry ---
assert.equal(CARD_WIDTH, 1200);
assert.equal(CARD_HEIGHT, 630);

// --- weather categorisation -> three distinct gradients ---
assert.equal(categorizeWeather('Clear'), 'clear');
assert.equal(categorizeWeather('Clouds'), 'clouds');
assert.equal(categorizeWeather('Rain'), 'rain');
assert.equal(categorizeWeather('Drizzle'), 'rain');
assert.equal(categorizeWeather('Thunderstorm'), 'rain');
assert.equal(categorizeWeather('Snow'), 'rain');
assert.equal(categorizeWeather('Mist'), 'clouds');
assert.equal(categorizeWeather(''), 'clear');
const gradients = Object.values(CARD_GRADIENTS).map(g => g.join(','));
assert.equal(new Set(gradients).size, 3, 'clear/clouds/rain must use different gradients');
for (const stops of Object.values(CARD_GRADIENTS)) {
    assert.equal(stops.length, 2);
    for (const c of stops) assert.match(c, /^#[0-9a-f]{6}$/i);
}

// --- temperature unit conversion (page <-> card consistency) ---
assert.equal(convertTemp(0, 'c'), 0);
assert.equal(convertTemp(0, 'f'), 32);
assert.equal(convertTemp(100, 'f'), 212);
assert.equal(convertTemp(25, 'f'), 77);
assert.equal(convertTemp(-40, 'f'), -40);

// --- download file name contains the city name ---
assert.equal(shareCardFileName('Cairo'), 'star-weather-cairo.png');
assert.equal(shareCardFileName('New York'), 'star-weather-new-york.png');
assert.equal(shareCardFileName('São Paulo'), 'star-weather-são-paulo.png');
assert.equal(shareCardFileName('   '), 'star-weather-city.png');
assert.ok(shareCardFileName('Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch').includes('llanfair'));

// --- long text fitting: shrink first, then truncate with ellipsis ---
const measure = (text, size) => text.length * size * 0.5; // rough monospace-ish model

const short = fitTextToWidth(measure, 'Cairo', 700, 64, 34);
assert.deepEqual(short, { text: 'Cairo', fontSize: 64, truncated: false });

const shrinkable = fitTextToWidth(measure, 'Thiruvananthapuram', 400, 64, 34);
assert.equal(shrinkable.truncated, false);
assert.ok(shrinkable.fontSize < 64, 'mid-length name should shrink the font');
assert.ok(measure(shrinkable.text, shrinkable.fontSize) <= 400);

const long = fitTextToWidth(
    measure,
    'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch',
    400,
    64,
    34,
);
assert.equal(long.fontSize, 34, 'very long name should bottom out at min size');
assert.equal(long.truncated, true);
assert.ok(long.text.endsWith('…'));
assert.ok(measure(long.text, long.fontSize) <= 400, 'truncated text must fit');

console.log('All share-card logic checks passed.');
