export type TemperatureUnit = 'c' | 'f';

/** Weather data is fetched in metric units; convert for display when needed. */
export const convertTemp = (celsius: number, unit: TemperatureUnit): number =>
    unit === 'f' ? (celsius * 9) / 5 + 32 : celsius;

export const unitLabel = (unit: TemperatureUnit): string => (unit === 'f' ? '°F' : '°C');
