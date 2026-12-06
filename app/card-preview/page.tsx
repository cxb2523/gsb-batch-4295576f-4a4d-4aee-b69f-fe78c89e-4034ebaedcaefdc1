'use client';

import ShareCardButton from '@/components/ShareCardButton';
import UnitToggle from '@/components/UnitToggle';
import { shareCardSamples } from '@/sample/shareCardSamples';

/**
 * Local verification page for the share card: renders the three weather
 * categories from sample data (no API key needed) and honours the global
 * °C/°F unit toggle. Open /card-preview while running `next dev`.
 */
const CardPreviewPage = () => {
    return (
        <div className="space-y-8 py-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold md:text-3xl">Share Card Preview</h1>
                    <p className="mt-1 text-sm text-gray-400">
                        Sample data only — covers clear / clouds / rain backgrounds, long city names and °C/°F
                        switching. Each click downloads a 1200×630 PNG named after the city.
                    </p>
                </div>
                <UnitToggle />
            </div>

            <div className="grid gap-6 lg:grid-cols-3">
                {shareCardSamples.map(sample => (
                    <div key={sample.city.name} className="rounded-xl bg-gray-800 p-4">
                        <p className="mb-1 truncate font-medium" title={sample.city.name}>
                            {sample.city.name}
                        </p>
                        <p className="mb-4 text-sm capitalize text-gray-400">
                            {sample.current.weather[0].main} · {sample.current.weather[0].description}
                        </p>
                        <ShareCardButton city={sample.city} current={sample.current} showPreview />
                    </div>
                ))}
            </div>
        </div>
    );
};

export default CardPreviewPage;
