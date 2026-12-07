/**
 * Whether the album page offers its ZIP (`/api/download/album`): downloads on
 * here (`HEDDOHON_DOWNLOADS`), a music server that makes one, and an account
 * it lets download. Navidrome reports the last as `downloadRole`, false for
 * every account while `ND_ENABLEDOWNLOADS=false` (0.64.2, checked
 * 2026-12-07). A server that does not say is offered the button, and its
 * refusal, if any, is a 403 from the route.
 *
 * The rights are read with the listings (`listings.ts`), so an album page
 * asks the music server for them at most once in 30 seconds per account.
 */
import { config } from './config';
import type { LibraryContext } from './library';
import { remembered } from './listings';

export async function albumDownload(ctx: LibraryContext): Promise<boolean> {
	if (!config().downloads || !ctx.backend.openAlbumArchive) return false;
	const rights = await remembered({ accountId: ctx.accountId, credential: ctx.credential }, 'rights', () =>
		ctx.backend.accountRights(ctx.credential)
	);
	return rights.admin !== null || rights.stream !== null ? rights.extra.includes('download') : true;
}
