/** A bot login on GitHub ends with "[bot]", for example "codecov[bot]". Returns the name without the suffix. */
export function authorName(login: string | undefined | null): { name: string; bot: boolean } {
    if (!login) return { name: 'unknown', bot: false };
    const bot = login.endsWith('[bot]');
    return { name: bot ? login.slice(0, -'[bot]'.length) : login, bot };
}
