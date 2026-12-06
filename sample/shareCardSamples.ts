import type { City } from '@/types/CityType';
import type { Current } from '@/types/WeatherType';

/**
 * Local sample data for verifying the share card (clear / clouds / rain
 * backgrounds, °C/°F switching, long-city-name truncation) without API keys.
 * Used by app/card-preview.
 */

interface ShareCardSample {
    city: City;
    current: Current;
}

const makeCurrent = (overrides: Partial<Current>): Current => ({
    dt: 1765000000,
    sunrise: 1764970000,
    sunset: 1765010000,
    temp: 20,
    feels_like: 19,
    pressure: 1013,
    humidity: 60,
    dew_point: 12,
    uvi: 3,
    clouds: 20,
    visibility: 10000,
    wind_speed: 3.5,
    wind_deg: 210,
    weather: [{ id: 800, main: 'Clear', description: 'clear sky', icon: '01d' }],
    ...overrides,
});

export const shareCardSamples: ShareCardSample[] = [
    {
        city: { name: 'Cairo', country: 'EG', state: 'Cairo', lat: 30.0444, lon: 31.2357 },
        current: makeCurrent({
            temp: 31.4,
            feels_like: 30.2,
            humidity: 24,
            wind_speed: 4.2,
            weather: [{ id: 800, main: 'Clear', description: 'clear sky', icon: '01d' }],
        }),
    },
    {
        city: { name: 'London', country: 'GB', state: 'England', lat: 51.5074, lon: -0.1278 },
        current: makeCurrent({
            temp: 13.8,
            feels_like: 12.9,
            humidity: 77,
            clouds: 90,
            wind_speed: 6.1,
            weather: [{ id: 804, main: 'Clouds', description: 'overcast clouds', icon: '04d' }],
        }),
    },
    {
        // Very long name on purpose — exercises the shrink/truncate logic.
        city: {
            name: 'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch',
            country: 'GB',
            state: 'Wales',
            lat: 53.2232,
            lon: -4.1966,
        },
        current: makeCurrent({
            temp: 9.6,
            feels_like: 7.1,
            humidity: 93,
            clouds: 100,
            wind_speed: 8.4,
            weather: [{ id: 501, main: 'Rain', description: 'moderate rain', icon: '10d' }],
        }),
    },
];

export default shareCardSamples;
