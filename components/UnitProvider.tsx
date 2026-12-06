'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { TemperatureUnit } from '@/lib/temperature';

interface UnitContextValue {
    unit: TemperatureUnit;
    toggleUnit: () => void;
}

const STORAGE_KEY = 'star-weather-unit';

const UnitContext = createContext<UnitContextValue | null>(null);

export const useTemperatureUnit = (): UnitContextValue => {
    const ctx = useContext(UnitContext);
    if (!ctx) throw new Error('useTemperatureUnit must be used within <UnitProvider>');
    return ctx;
};

const UnitProvider = ({ children }: { children: ReactNode }) => {
    const [unit, setUnit] = useState<TemperatureUnit>('c');

    useEffect(() => {
        try {
            const saved = window.localStorage.getItem(STORAGE_KEY);
            if (saved === 'c' || saved === 'f') setUnit(saved);
        } catch {
            // localStorage unavailable — keep default
        }
    }, []);

    const toggleUnit = useCallback(() => {
        setUnit(prev => {
            const next: TemperatureUnit = prev === 'c' ? 'f' : 'c';
            try {
                window.localStorage.setItem(STORAGE_KEY, next);
            } catch {
                // ignore persistence failures
            }
            return next;
        });
    }, []);

    const value = useMemo(() => ({ unit, toggleUnit }), [unit, toggleUnit]);

    return <UnitContext.Provider value={value}>{children}</UnitContext.Provider>;
};

export default UnitProvider;
