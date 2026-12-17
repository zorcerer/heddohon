/**
 * The player sheet on a phone turning into the dock as it closes, and back
 * out of it as it opens.
 *
 * The sheet shrinks into the dock's outline while its contents fade, and the
 * cover flies from the top of the sheet to the thumbnail in the dock. Before,
 * it slid off the foot of the screen and left the dock behind, unrelated.
 *
 * Everything that moves obeys the glass rules in `app.css`. The sheet's
 * wrapper is transformed, and a transform is not a backdrop root, so the panel
 * keeps its blur. Opacity goes on the panel's contents, never on the panel or
 * anything around it. The flying cover is a box of its own, over everything,
 * holding no glass.
 *
 * The CSS slide stays for what this does not cover: a wider screen, reduced
 * motion, and nothing playing (so no dock row to land in).
 */
import { tick } from 'svelte';
import { DUR, EASE_OUT_CSS } from './motion';
import { takeRelease } from './sheet.svelte';

/**
 * `morphing` holds the wrapper where the transform can move it (untranslated,
 * visible, no CSS transition) for the length of the animation. `parking` is
 * the one frame after a close in which the closed state lands without its
 * transition, so the sheet does not slide off from where the morph left it.
 */
export const sheetMorph = $state<{ phase: 'morphing' | 'parking' | null }>({ phase: null });

let running: Animation[] = [];
/** The flying cover's own animations, which outlive the rest of a close. */
let flying: Animation[] = [];
let ghost: HTMLElement | null = null;
let hiddenArt: HTMLElement | null = null;
let handover: ReturnType<typeof setTimeout> | null = null;

function cleanUp() {
	if (handover !== null) {
		clearTimeout(handover);
		handover = null;
	}
	for (const animation of running) animation.cancel();
	running = [];
	flying = [];
	ghost?.remove();
	ghost = null;
	if (hiddenArt) hiddenArt.style.visibility = '';
	hiddenArt = null;
}

/**
 * The flying cover goes once the dock's own art is in.
 *
 * It is held past the morph by the dock's fade, which starts as the sheet
 * goes (`--dur-morph`, then `--dur-hover`). Removed with the sheet, it
 * vanished while the dock was still at opacity 0, and the cover blinked out
 * and back in.
 */
function releaseGhost() {
	handover = null;
	for (const animation of flying) animation.cancel();
	flying = [];
	running = [];
	ghost?.remove();
	ghost = null;
	if (hiddenArt) hiddenArt.style.visibility = '';
	hiddenArt = null;
}

/** The cover's image in `root`, if it has one decoded to show. */
function coverIn(root: Element | null): HTMLImageElement | null {
	const image = root?.querySelector<HTMLImageElement>('img.current');
	return image && image.complete && image.naturalWidth > 0 ? image : null;
}

/**
 * The cover at `width` by `height`, with the sheet's foot fade drawn into the
 * pixels as alpha. A CSS mask on the flying ghost was not painted by iOS
 * Safari until the ghost landed; a canvas is drawn on the first frame.
 */
function fadedPicture(image: HTMLImageElement, width: number, height: number): HTMLCanvasElement {
	const canvas = document.createElement('canvas');
	const ratio = Math.min(window.devicePixelRatio || 1, 3);
	const w = Math.max(1, Math.round(width * ratio));
	const h = Math.max(1, Math.round(height * ratio));
	canvas.width = w;
	canvas.height = h;
	const context = canvas.getContext('2d');
	if (!context) return canvas;
	const cover = Math.max(w / image.naturalWidth, h / image.naturalHeight);
	const sw = w / cover;
	const sh = h / cover;
	context.drawImage(image, (image.naturalWidth - sw) / 2, (image.naturalHeight - sh) / 2, sw, sh, 0, 0, w, h);
	context.globalCompositeOperation = 'destination-in';
	const fade = context.createLinearGradient(0, 0, 0, h);
	fade.addColorStop(0, 'rgba(0, 0, 0, 1)');
	fade.addColorStop(0.68, 'rgba(0, 0, 0, 1)');
	fade.addColorStop(1, 'rgba(0, 0, 0, 0)');
	context.fillStyle = fade;
	context.fillRect(0, 0, w, h);
	return canvas;
}

function place(el: HTMLElement, box: DOMRect) {
	el.style.left = `${box.left}px`;
	el.style.top = `${box.top}px`;
	el.style.width = `${box.width}px`;
	el.style.height = `${box.height}px`;
}

/**
 * Starts the morph for a sheet that is `opening` or closing. Called in the
 * update that changes `panelOpen`, so the wrapper is held by `morphing` before
 * the CSS slide can start.
 */
export function morphSheet(opening: boolean) {
	cleanUp();
	const from = opening ? 0 : takeRelease();
	sheetMorph.phase = 'morphing';
	void tick().then(() => run(opening, from));
}

function run(opening: boolean, pulled: number) {
	const wrapper = document.querySelector<HTMLElement>('.app > .player');
	const panel = wrapper?.querySelector<HTMLElement>('aside.panel');
	const dock = document.querySelector<HTMLElement>('.phone-dock');
	const dockArt = dock?.querySelector<HTMLElement>('.art') ?? null;
	if (!wrapper || !panel || !dock || !dockArt) {
		sheetMorph.phase = null;
		return;
	}

	const duration = opening ? DUR.travel : DUR.morph;
	const sheet = wrapper.getBoundingClientRect();
	const target = dock.getBoundingClientRect();
	// Both covers are measured before anything is animated. With `fill: 'both'`
	// the wrapper's first keyframe applies when it is created, and the sheet's
	// cover measured after it came out squashed to the dock: 367 by 74 instead
	// of 367 by 517 at 393 by 852. The flying cover then opened into a strip
	// across the dock. Closing after a pull, the pull was counted twice.
	const sheetArt = panel.querySelector<HTMLElement>('.stage .art');
	const big = sheetArt?.getBoundingClientRect();
	const small = dockArt.getBoundingClientRect();
	const sx = target.width / sheet.width;
	const sy = target.height / sheet.height;
	const docked = `translate(${target.left - sheet.left}px, ${target.top - sheet.top}px) scale(${sx}, ${sy})`;
	const lifted = `translate(0px, ${pulled}px) scale(1, 1)`;

	// The corners are drawn in the panel's own space, which is scaled by a
	// different amount each way. These radii come out as the dock's once scaled.
	const radius = getComputedStyle(panel).borderTopLeftRadius;
	const dockRadius = Number.parseFloat(getComputedStyle(dock).borderTopLeftRadius);
	const squashed = `${dockRadius / sx}px / ${dockRadius / sy}px`;

	const options: KeyframeAnimationOptions = { duration, easing: EASE_OUT_CSS, fill: 'both' };
	wrapper.style.transformOrigin = '0 0';
	running.push(
		wrapper.animate({ transform: opening ? [docked, 'none'] : [lifted, docked] }, options),
		panel.animate({ borderRadius: opening ? [squashed, radius] : [radius, squashed] }, options)
	);

	// Gone by 30 percent on the way down, and in from halfway on the way up: the
	// views that are not the artwork are not shown squeezed to a 60px strip. The
	// chrome slides out of the panel's clip instead of fading: opacity on an
	// ancestor of the round buttons (which carry glass) drops their backdrop
	// blur, so they brightened and snapped dark again when the morph ended. The
	// stage keeps its opacity for the same reason; its artwork is hidden while
	// the ghost draws it, and any queue or lyrics under it fade as children.
	const fade = opening
		? [{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }]
		: [{ opacity: 1 }, { opacity: 0, offset: 0.3 }, { opacity: 0 }];
	const grabber = panel.querySelector<HTMLElement>(':scope > .grabber');
	if (grabber) running.push(grabber.animate(fade, { duration, easing: 'linear', fill: 'both' }));
	const chrome = panel.querySelector<HTMLElement>(':scope > .chrome');
	if (chrome) {
		// Far enough to leave the panel's clip, not the whole height: the chrome
		// sits in the lower part of the panel.
		const pushed = panel.getBoundingClientRect().bottom - chrome.getBoundingClientRect().top;
		running.push(
			chrome.animate(
				opening ? [{ translate: `0 ${pushed}px` }, { translate: '0 0' }] : [{ translate: '0 0' }, { translate: `0 ${pushed}px` }],
				options
			)
		);
	}
	for (const part of panel.querySelectorAll<HTMLElement>(':scope > .stage > :not(.art)')) {
		running.push(part.animate(fade, { duration, easing: 'linear', fill: 'both' }));
	}

	// The cover, between the top of the sheet and the thumbnail in the dock.
	const image = coverIn(sheetArt) ?? coverIn(dockArt);
	// The sheet's own cover is hidden for the whole morph, so the flying one is
	// the only cover on screen. The fade alone left it showing, squashed, for
	// the first 30 percent of a close (down to 0.32 of its height at 120ms) and
	// from halfway through an open.
	if (sheetArt) {
		hiddenArt = sheetArt;
		sheetArt.style.visibility = 'hidden';
	}
	if (sheetArt && big && image) {
		ghost = document.createElement('div');
		ghost.setAttribute('aria-hidden', 'true');
		ghost.className = 'hh-cover-ghost';
		const inside = document.createElement('div');
		const picture = fadedPicture(image, big.width, big.height);
		const layer = document.createElement('span');
		inside.append(picture, layer);
		ghost.append(inside);
		// Closing only: a plain copy over the faded one takes the fade away as
		// the cover lands on the dock. Opening keeps the sheet's fade from the
		// first frame; animating it in darkened the artwork's foot for the whole
		// travel.
		const plain = document.createElement('img');
		if (!opening) {
			plain.className = 'plain';
			plain.src = image.currentSrc || image.src;
			plain.alt = '';
			ghost.append(plain);
		}
		// Laid out at the sheet's full size and moved by a transform, so the
		// picture and its layer are rasterised once at that size. Animating the
		// box resized them on every frame.
		place(ghost, big);
		ghost.style.transformOrigin = '0 0';
		document.body.append(ghost);
		// The sheet's cover is drawn its own way: a filter on the picture (grey,
		// for Duotone), a layer over it (grain, Terminal's dots, scanlines, or
		// Duotone's colour), and a mask that fades its foot into the controls.
		// The dock's is drawn plainly. The flying one copies the sheet's and turns
		// from one to the other on the way. It flew plain, and the layer and the
		// fade snapped on as the sheet's cover was shown at the end of an open.
		const turn = (from: Keyframe, to: Keyframe) => (opening ? [from, to] : [to, from]);
		const sheetCover = sheetArt.querySelector('.cover');
		const filter = sheetCover ? getComputedStyle(sheetCover).filter : 'none';
		const sheetStyle = getComputedStyle(sheetArt);
		const fadeMask = [sheetStyle.getPropertyValue('mask-image'), sheetStyle.getPropertyValue('-webkit-mask-image')].find(
			(value) => value && value !== 'none'
		);
		const drawn = getComputedStyle(sheetArt, '::after');
		for (const name of [
			'background-image',
			'background-color',
			'background-size',
			'background-position',
			'background-repeat',
			'mix-blend-mode'
		]) {
			layer.style.setProperty(name, drawn.getPropertyValue(name));
		}
		// The layer may have a mask of its own (Terminal's dots), and the sheet's
		// fade applies to it as well. CSS masks multiply with `intersect`; both
		// live on the span since iOS Safari did not draw the mask on its wrapper
		// while the ghost moved.
		const drawnMask = [drawn.getPropertyValue('mask-image'), drawn.getPropertyValue('-webkit-mask-image')].find(
			(value) => value && value !== 'none'
		);
		const masks = [fadeMask, drawnMask].filter(Boolean).join(', ');
		if (masks) {
			layer.style.setProperty('-webkit-mask-image', masks);
			layer.style.setProperty('mask-image', masks);
			layer.style.setProperty('-webkit-mask-repeat', 'no-repeat');
			layer.style.setProperty('mask-repeat', 'no-repeat');
			layer.style.setProperty('-webkit-mask-position', '0 0');
			layer.style.setProperty('mask-position', '0 0');
			layer.style.setProperty('-webkit-mask-size', '100% 100%');
			layer.style.setProperty('mask-size', '100% 100%');
			if (fadeMask && drawnMask) {
				layer.style.setProperty('-webkit-mask-composite', 'source-in');
				layer.style.setProperty('mask-composite', 'intersect');
			}
		}
		flying.push(
			picture.animate(turn({ filter: 'none' }, { filter }), options),
			layer.animate(turn({ opacity: 0 }, { opacity: 1 }), options)
		);
		if (!opening) {
			flying.push(
				plain.animate(turn({ filter: 'none' }, { filter }), options),
				plain.animate([{ opacity: 0 }, { opacity: 1 }], options)
			);
		}
		const corner = (el: Element, side: string): number =>
			Number.parseFloat(getComputedStyle(el).getPropertyValue(`border-${side}-radius`)) || 0;
		const sides = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
		const bigRadii = sides.map((side) => corner(sheetArt.querySelector('img') ?? sheetArt, side));
		const smallRadii = sides.map((side) => corner(dockArt, side));
		const widthRatio = big.width / small.width;
		const heightRatio = big.height / small.height;
		const smallBase =
			smallRadii.map((r) => `${r * widthRatio}px`).join(' ') +
			' / ' +
			smallRadii.map((r) => `${r * heightRatio}px`).join(' ');
		const bigBase = bigRadii.map((r) => `${r}px`).join(' ') + ' / ' + bigRadii.map((r) => `${r}px`).join(' ');
		const dockedArt = `translate(${small.left - big.left}px, ${small.top - big.top}px) scale(${small.width / big.width}, ${small.height / big.height})`;
		const liftedArt = `translate(0px, ${pulled}px) scale(1, 1)`;
		const rest = 'translate(0px, 0px) scale(1, 1)';
		flying.push(
			ghost.animate(
				opening
					? [
							{ transform: dockedArt, borderRadius: smallBase },
							{ transform: rest, borderRadius: bigBase }
						]
					: [
							{ transform: liftedArt, borderRadius: bigBase },
							{ transform: dockedArt, borderRadius: smallBase }
						],
				options
			)
		);
	}

	running.push(...flying);

	// Finished by the animation, or by the clock if the animation is held up. A
	// page that stops drawing frames (a backgrounded tab, or headless WebKit,
	// where this was found) leaves it pending, and a sheet held mid-morph
	// cannot be pressed.
	const mine = ++generation;
	const done = () => {
		if (mine === generation) finish(opening);
	};
	const fallback = setTimeout(done, duration + 200);
	void running[0].finished.then(
		() => {
			clearTimeout(fallback);
			done();
		},
		() => clearTimeout(fallback)
	);
}

/** Which morph is current, so a finish from an earlier one does nothing. */
let generation = 0;

function finish(opening: boolean) {
	generation++;
	const wrapper = document.querySelector<HTMLElement>('.app > .player');
	if (opening) {
		sheetMorph.phase = null;
		cleanUp();
		if (wrapper) wrapper.style.transformOrigin = '';
		return;
	}
	// Closed: the closed state lands with its transition held off, so the sheet
	// is hidden where it is and does not slide away. Styles are read once with
	// `parking` on, which settles the closed state before the class comes off.
	// Waiting a frame for it would never end where no frames are drawn.
	sheetMorph.phase = 'parking';
	void tick().then(() => {
		// The sheet's own animations go; the flying cover stays for the dock's
		// fade, which starts as the sheet goes.
		for (const animation of running) if (!flying.includes(animation)) animation.cancel();
		running = [...flying];
		if (wrapper) {
			wrapper.style.transformOrigin = '';
			void getComputedStyle(wrapper).visibility;
		}
		if (sheetMorph.phase === 'parking') sheetMorph.phase = null;
		if (ghost) handover = setTimeout(releaseGhost, DUR.hover);
	});
}
