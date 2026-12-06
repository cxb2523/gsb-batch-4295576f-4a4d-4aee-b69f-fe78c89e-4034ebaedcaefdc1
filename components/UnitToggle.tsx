'use client';

import { useTemperatureUnit } from './UnitProvider';

const UnitToggle = ({ className = '' }: { className?: string }) => {
    const { unit, toggleUnit } = useTemperatureUnit();

    return (
        <button
            type="button"
            onClick={toggleUnit}
            aria-label="Toggle temperature unit"
            title="Switch between Celsius and Fahrenheit"
            className={`flex items-center gap-1 rounded-full bg-gray-700/75 px-3 py-1 text-xs font-semibold text-gray-300 transition hover:bg-gray-600 md:text-sm ${className}`}
        >
            <span className={unit === 'c' ? 'text-white' : 'opacity-50'}>°C</span>
            <span className="opacity-40">|</span>
            <span className={unit === 'f' ? 'text-white' : 'opacity-50'}>°F</span>
        </button>
    );
};

export default UnitToggle;
