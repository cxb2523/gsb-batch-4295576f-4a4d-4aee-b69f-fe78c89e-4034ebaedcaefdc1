'use client';

import { convertTemp } from '@/lib/temperature';
import { useTemperatureUnit } from './UnitProvider';

interface Props {
    celsius: number;
    fractionDigits?: number;
    withUnit?: boolean;
    className?: string;
}

/** Renders a metric (°C) temperature in the page's current temperature unit. */
const Temperature = ({ celsius, fractionDigits = 0, withUnit = true, className }: Props) => {
    const { unit } = useTemperatureUnit();
    return (
        <span className={className}>
            {convertTemp(celsius, unit).toFixed(fractionDigits)}°{withUnit ? (unit === 'f' ? 'F' : 'C') : ''}
        </span>
    );
};

export default Temperature;
