/**
 * `Content-Disposition: attachment` for a download whose name comes from
 * tags, which anyone who can edit the library writes. The name is given
 * twice: plain ASCII for old clients, and the UTF-8 one RFC 6266 defines,
 * which current browsers prefer. Anything that could end the header or name a
 * path is removed first.
 *
 * `parts` are joined with " - " ("Artist - Title"); `fallback` stands in for
 * a name with nothing left. `extension` must be 1 to 5 lowercase letters or
 * digits, or it becomes `other`.
 */
export function attachment(parts: (string | null | undefined)[], fallback: string, extension: string, other: string): string {
	const base =
		parts
			.filter(Boolean)
			.join(' - ')
			// Path separators, the characters Windows refuses, quotes and every
			// control character, including CR and LF.
			.replace(/[\\/:*?"<>|\p{C}]/gu, '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 150) || fallback;
	const name = `${base}.${/^[a-z0-9]{1,5}$/.test(extension) ? extension : other}`;
	const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/[%;]/g, '_');
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
