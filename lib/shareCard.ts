import { convertTemp, type TemperatureUnit } from './temperature.ts';

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

export type WeatherCategory = 'clear' | 'clouds' | 'rain';

/** Map an OpenWeather `weather.main` value onto the three card background categories. */
export const categorizeWeather = (main: string): WeatherCategory => {
    const m = (main || '').toLowerCase();
    if (/(rain|drizzle|thunder|storm|shower|snow|sleet|hail|squall|tornado)/.test(m)) return 'rain';
    if (/(cloud|mist|fog|haze|smoke|dust|sand|ash|overcast)/.test(m)) return 'clouds';
    return 'clear';
};

export const CARD_GRADIENTS: Record<WeatherCategory, readonly [string, string]> = {
    clear: ['#ff8e3c', '#ffc837'],
    clouds: ['#536976', '#292e49'],
    rain: ['#203a43', '#2c5364'],
};

/** Download file name for the share card — always contains the (slugified) city name. */
export const shareCardFileName = (cityName: string): string => {
    const slug = cityName
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '');
    return `star-weather-${slug || 'city'}.png`;
};

export interface FittedText {
    text: string;
    fontSize: number;
    truncated: boolean;
}

/**
 * Shrink `text` (down to `minSize`) so it fits `maxWidth`; if it still does not
 * fit, truncate with an ellipsis. `measure` is injected so this stays testable
 * outside the browser.
 */
export const fitTextToWidth = (
    measure: (text: string, fontSize: number) => number,
    text: string,
    maxWidth: number,
    baseSize: number,
    minSize: number,
): FittedText => {
    let size = baseSize;
    while (size > minSize && measure(text, size) > maxWidth) size -= 2;
    if (measure(text, size) <= maxWidth) return { text, fontSize: size, truncated: false };

    let t = text;
    while (t.length > 1 && measure(t.trimEnd() + '…', size) > maxWidth) t = t.slice(0, -1);
    return { text: t.trimEnd() + '…', fontSize: size, truncated: true };
};

export interface ShareCardData {
    cityName: string;
    country?: string;
    /** Temperature in Celsius (the API returns metric units). */
    tempCelsius: number;
    description: string;
    humidity: number;
    /** Wind speed in m/s (matches what the page displays). */
    windSpeed: number;
    weatherMain: string;
    iconCode?: string;
    unit: TemperatureUnit;
}

const throwIfAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted) throw new DOMException('Share card generation was aborted', 'AbortError');
};

const getFontFamily = (): string => {
    try {
        const family = window.getComputedStyle(document.body).fontFamily;
        return family && family.length < 300 ? family : 'sans-serif';
    } catch {
        return 'sans-serif';
    }
};

/** Wait (best-effort, bounded) until the page fonts are ready for canvas use. */
const waitForFonts = async (family: string, signal?: AbortSignal): Promise<void> => {
    try {
        await Promise.race([
            (async () => {
                await document.fonts.ready;
                throwIfAborted(signal);
                await Promise.all(
                    ['400', '500', '600', '700', '800'].map(weight =>
                        document.fonts.load(`${weight} 64px ${family}`).catch(() => [] as FontFace[]),
                    ),
                );
            })(),
            new Promise<void>(resolve => setTimeout(resolve, 4000)),
        ]);
    } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        // Font loading is best-effort — fall back to system fonts.
    }
};

/** Load the OpenWeather icon; resolves to null on failure/abort so a vector fallback can be drawn. */
const loadIconImage = (iconCode: string, signal?: AbortSignal): Promise<HTMLImageElement | null> =>
    new Promise(resolve => {
        if (signal?.aborted) return resolve(null);

        let timer: ReturnType<typeof setTimeout>;
        const onAbort = () => done(null);
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        };
        const done = (result: HTMLImageElement | null) => {
            cleanup();
            resolve(result);
        };

        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => done(img);
        img.onerror = () => done(null);
        timer = setTimeout(() => done(null), 5000);
        signal?.addEventListener('abort', onAbort, { once: true });
        img.src = `https://openweathermap.org/img/wn/${iconCode}@4x.png`;
    });

type Ctx = CanvasRenderingContext2D;

const roundedRect = (ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
};

const drawSun = (ctx: Ctx, cx: number, cy: number, r: number): void => {
    ctx.save();
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.45, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = r * 0.09;
    for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r * 0.62, cy + Math.sin(a) * r * 0.62);
        ctx.lineTo(cx + Math.cos(a) * r * 0.9, cy + Math.sin(a) * r * 0.9);
        ctx.stroke();
    }
    ctx.restore();
};

const drawCloud = (ctx: Ctx, cx: number, cy: number, r: number): void => {
    ctx.save();
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.beginPath();
    ctx.arc(cx - r * 0.38, cy + r * 0.12, r * 0.34, 0, Math.PI * 2);
    ctx.arc(cx, cy - r * 0.14, r * 0.44, 0, Math.PI * 2);
    ctx.arc(cx + r * 0.4, cy + r * 0.12, r * 0.32, 0, Math.PI * 2);
    ctx.fill();
    roundedRect(ctx, cx - r * 0.66, cy + r * 0.05, r * 1.32, r * 0.42, r * 0.2);
    ctx.fill();
    ctx.restore();
};

const drawRain = (ctx: Ctx, cx: number, cy: number, r: number): void => {
    drawCloud(ctx, cx, cy - r * 0.22, r * 0.8);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineCap = 'round';
    ctx.lineWidth = r * 0.08;
    for (const dx of [-0.36, 0, 0.36]) {
        ctx.beginPath();
        ctx.moveTo(cx + r * dx + r * 0.08, cy + r * 0.42);
        ctx.lineTo(cx + r * dx - r * 0.08, cy + r * 0.72);
        ctx.stroke();
    }
    ctx.restore();
};

const drawFallbackIcon = (ctx: Ctx, category: WeatherCategory, cx: number, cy: number, r: number): void => {
    if (category === 'clear') drawSun(ctx, cx, cy, r);
    else if (category === 'clouds') drawCloud(ctx, cx, cy, r);
    else drawRain(ctx, cx, cy, r);
};

const drawCard = (ctx: Ctx, data: ShareCardData, icon: HTMLImageElement | null, fontFamily: string): void => {
    const category = categorizeWeather(data.weatherMain);
    const [from, to] = CARD_GRADIENTS[category];
    const pad = 72;
    const font = (weight: number, size: number) => `${weight} ${size}px ${fontFamily}`;

    // Background gradient
    const bg = ctx.createLinearGradient(0, 0, CARD_WIDTH, CARD_HEIGHT);
    bg.addColorStop(0, from);
    bg.addColorStop(1, to);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

    // Bottom scrim so white text stays readable on every gradient
    const scrim = ctx.createLinearGradient(0, 0, 0, CARD_HEIGHT);
    scrim.addColorStop(0, 'rgba(0,0,0,0.08)');
    scrim.addColorStop(1, 'rgba(0,0,0,0.35)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

    // Icon zone (right side)
    const iconR = 130;
    const iconCx = CARD_WIDTH - pad - iconR;
    const iconCy = 300;
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.arc(iconCx, iconCy, iconR + 40, 0, Math.PI * 2);
    ctx.fill();
    if (icon) {
        const size = iconR * 2;
        ctx.drawImage(icon, iconCx - iconR, iconCy - iconR, size, size);
    } else {
        drawFallbackIcon(ctx, category, iconCx, iconCy, iconR * 0.8);
    }

    // All text stays left of the icon zone
    const maxTextWidth = iconCx - iconR - 60 - pad;

    ctx.textBaseline = 'alphabetic';
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 2;

    // City name (shrinks, then truncates, when too long)
    const city = fitTextToWidth(
        (text, size) => {
            ctx.font = font(600, size);
            return ctx.measureText(text).width;
        },
        data.cityName,
        maxTextWidth,
        64,
        34,
    );
    ctx.font = font(600, city.fontSize);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(city.text, pad, 140);

    // Country + date
    const dateStr = new Date().toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
    });
    const subtitle = [data.country, dateStr].filter(Boolean).join('  ·  ');
    ctx.font = font(500, 28);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillText(subtitle, pad, 190);

    // Temperature in the currently selected unit
    const tempValue = convertTemp(data.tempCelsius, data.unit).toFixed(0);
    const unitLetter = data.unit === 'f' ? 'F' : 'C';
    ctx.font = font(800, 180);
    const tempWidth = ctx.measureText(`${tempValue}°`).width;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(`${tempValue}°`, pad, 420);
    ctx.font = font(700, 84);
    ctx.fillText(unitLetter, pad + tempWidth + 12, 420);

    // Weather description
    const description = data.description
        ? data.description.charAt(0).toUpperCase() + data.description.slice(1)
        : categorizeWeather(data.weatherMain);
    const desc = fitTextToWidth(
        (text, size) => {
            ctx.font = font(500, size);
            return ctx.measureText(text).width;
        },
        description,
        maxTextWidth,
        40,
        26,
    );
    ctx.font = font(500, desc.fontSize);
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.fillText(desc.text, pad, 480);

    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Humidity / wind pills
    const drawPill = (x: number, y: number, label: string, value: string): number => {
        ctx.font = font(500, 28);
        const labelWidth = ctx.measureText(label).width;
        ctx.font = font(700, 32);
        const valueWidth = ctx.measureText(value).width;
        const width = 32 + labelWidth + 18 + valueWidth + 32;

        ctx.fillStyle = 'rgba(255,255,255,0.16)';
        roundedRect(ctx, x, y, width, 66, 33);
        ctx.fill();

        ctx.font = font(500, 28);
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.fillText(label, x + 32, y + 43);
        ctx.font = font(700, 32);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(value, x + 32 + labelWidth + 18, y + 43);
        return width;
    };

    const pillY = CARD_HEIGHT - pad - 66;
    const humidityWidth = drawPill(pad, pillY, 'Humidity', `${data.humidity}%`);
    drawPill(pad + humidityWidth + 20, pillY, 'Wind', `${data.windSpeed.toFixed(1)} m/s`);

    // Branding
    ctx.font = font(600, 26);
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.textAlign = 'right';
    ctx.fillText('Star Weather', CARD_WIDTH - pad, CARD_HEIGHT - pad - 18);
    ctx.textAlign = 'left';
};

/**
 * Render the 1200×630 share card to a PNG blob. Async: waits for fonts and the
 * weather icon. Pass an AbortSignal to cancel — aborted/stale generations throw
 * an AbortError instead of resolving, so callers can safely discard them.
 */
export const generateShareCardImage = async (data: ShareCardData, signal?: AbortSignal): Promise<Blob> => {
    throwIfAborted(signal);
    if (typeof document === 'undefined') {
        throw new Error('Share card can only be generated in a browser');
    }

    const fontFamily = getFontFamily();
    await waitForFonts(fontFamily, signal);
    throwIfAborted(signal);

    const icon = data.iconCode ? await loadIconImage(data.iconCode, signal) : null;
    throwIfAborted(signal);

    const canvas = document.createElement('canvas');
    canvas.width = CARD_WIDTH;
    canvas.height = CARD_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context is not available');

    drawCard(ctx, data, icon, fontFamily);

    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
            blob => (blob ? resolve(blob) : reject(new Error('Failed to encode the share card image'))),
            'image/png',
        );
    });
};
