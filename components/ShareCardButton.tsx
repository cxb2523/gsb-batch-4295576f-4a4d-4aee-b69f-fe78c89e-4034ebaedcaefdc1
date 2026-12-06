'use client';

import { useEffect, useRef, useState } from 'react';
import { FaDownload, FaExclamationTriangle, FaRedo } from 'react-icons/fa';
import type { City } from '@/types/CityType';
import type { Current } from '@/types/WeatherType';
import { generateShareCardImage, shareCardFileName } from '@/lib/shareCard';
import { useTemperatureUnit } from './UnitProvider';

interface Props {
    city: City;
    current: Current;
    /** Also render the generated card inline (used by the sample preview page). */
    showPreview?: boolean;
}

type Status = 'idle' | 'generating' | 'error';

const ShareCardButton = ({ city, current, showPreview = false }: Props) => {
    const { unit } = useTemperatureUnit();
    const [status, setStatus] = useState<Status>('idle');
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);

    // Monotonic generation counter — any in-flight result with an older id is stale.
    const seqRef = useRef(0);
    const abortRef = useRef<AbortController | null>(null);
    const previewUrlRef = useRef<string | null>(null);

    const cityKey = `${city.name}|${city.lat}|${city.lon}`;

    // City, unit or fresh weather data invalidates any in-flight generation.
    useEffect(() => {
        seqRef.current += 1;
        abortRef.current?.abort();
        setStatus('idle');
    }, [cityKey, unit, current.dt]);

    // Abort in-flight work and release the preview URL on unmount.
    useEffect(
        () => () => {
            abortRef.current?.abort();
            if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        },
        [],
    );

    const handleGenerate = async () => {
        if (status === 'generating') return; // rapid clicks collapse into one generation

        const seq = ++seqRef.current;
        abortRef.current?.abort(); // supersede any previous in-flight generation
        const controller = new AbortController();
        abortRef.current = controller;
        setStatus('generating');

        try {
            const blob = await generateShareCardImage(
                {
                    cityName: city.name,
                    country: city.country,
                    tempCelsius: current.temp,
                    description: current.weather[0]?.description ?? '',
                    humidity: current.humidity,
                    windSpeed: current.wind_speed,
                    weatherMain: current.weather[0]?.main ?? '',
                    iconCode: current.weather[0]?.icon,
                    unit,
                },
                controller.signal,
            );

            if (seq !== seqRef.current) return; // stale (city/unit changed) — discard

            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = shareCardFileName(city.name);
            document.body.appendChild(link);
            link.click();
            link.remove();

            if (showPreview) {
                if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
                previewUrlRef.current = url;
                setPreviewUrl(url);
            } else {
                setTimeout(() => URL.revokeObjectURL(url), 5000);
            }

            setStatus('idle');
        } catch (error) {
            if (seq !== seqRef.current) return; // stale failure — ignore
            if (error instanceof DOMException && error.name === 'AbortError') return;
            console.error('Share card generation failed:', error);
            setStatus('error');
        }
    };

    return (
        <div>
            <div className="flex flex-wrap items-center gap-3">
                <button
                    type="button"
                    onClick={handleGenerate}
                    disabled={status === 'generating'}
                    className="flex items-center gap-2 rounded-full bg-sky-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60 md:text-sm"
                >
                    {status === 'generating' ? (
                        <>
                            <span className="size-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                            Generating…
                        </>
                    ) : status === 'error' ? (
                        <>
                            <FaRedo /> Retry
                        </>
                    ) : (
                        <>
                            <FaDownload /> Share Image
                        </>
                    )}
                </button>
                {status === 'error' && (
                    <p className="flex items-center gap-1 text-xs text-red-400 md:text-sm" role="alert">
                        <FaExclamationTriangle /> Failed to generate the image. Please try again.
                    </p>
                )}
            </div>
            {showPreview && previewUrl && (
                <img
                    src={previewUrl}
                    alt={`Weather share card for ${city.name}`}
                    className="mt-4 w-full rounded-lg shadow-lg"
                />
            )}
        </div>
    );
};

export default ShareCardButton;
