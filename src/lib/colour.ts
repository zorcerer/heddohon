/** Colour arithmetic shared by the scheme engine and its editor. */

export type Rgb = [number, number, number];

export function rgb(colour: string): Rgb {
	const n = Number.parseInt(colour.slice(1), 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function hex([r, g, b]: Rgb): string {
	return `#${[r, g, b].map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')}`;
}

/** `a` taken `amount` (0…1) of the way to `b`. */
export function mix(a: string, b: string, amount: number): string {
	const [x, y] = [rgb(a), rgb(b)];
	return hex([0, 1, 2].map((i) => x[i] + (y[i] - x[i]) * amount) as Rgb);
}

export function luminance(colour: string): number {
	const linear = (part: number) => {
		const c = part / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	};
	const [r, g, b] = rgb(colour).map(linear);
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
	const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
	return (x + 0.05) / (y + 0.05);
}
