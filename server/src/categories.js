// Built-in domain categories. Subdomains match automatically (e.g. m.youtube.com -> youtube.com).
// Admins extend filtering with each policy's own block and allow lists.
export const CATEGORIES = {
  Education: ['khanacademy.org', 'quizlet.com', 'desmos.com', 'wikipedia.org', 'britannica.com', 'ixl.com', 'newsela.com',
    'commonlit.org', 'brainpop.com', 'code.org', 'scratch.mit.edu', 'duolingo.com', 'edpuzzle.com', 'kahoot.it', 'kahoot.com',
    'gimkit.com', 'blooket.com', 'nearpod.com', 'peardeck.com', 'flocabulary.com', 'readworks.org', 'mathway.com', 'geogebra.org',
    'nationalgeographic.com', 'pbslearningmedia.org', 'ck12.org', 'coursera.org', 'edx.org', 'noredink.com', 'deltamath.com',
    'turnitin.com', 'quizizz.com', 'wayground.com', 'flipgrid.com', 'canvas.instructure.com', 'schoology.com', 'clever.com', 'classlink.com'],
  Productivity: ['docs.google.com', 'drive.google.com', 'classroom.google.com', 'sheets.google.com', 'slides.google.com',
    'forms.google.com', 'sites.google.com', 'office.com', 'microsoft365.com', 'onedrive.live.com', 'canva.com', 'padlet.com',
    'notion.so', 'dropbox.com', 'wevideo.com', 'adobe.com', 'zoom.us', 'meet.google.com', 'teams.microsoft.com', 'mail.google.com'],
  Search: ['google.com', 'bing.com', 'duckduckgo.com', 'yahoo.com', 'ecosia.org', 'kiddle.co'],
  News: ['nytimes.com', 'washingtonpost.com', 'cnn.com', 'bbc.com', 'bbc.co.uk', 'npr.org', 'apnews.com', 'reuters.com',
    'foxnews.com', 'nbcnews.com', 'abcnews.go.com', 'cbsnews.com', 'usatoday.com', 'theguardian.com', 'time.com', 'pbs.org'],
  Video: ['youtube.com', 'youtu.be', 'netflix.com', 'hulu.com', 'disneyplus.com', 'max.com', 'primevideo.com', 'twitch.tv',
    'vimeo.com', 'dailymotion.com', 'crunchyroll.com', 'peacocktv.com', 'paramountplus.com', 'tubitv.com', 'pluto.tv', 'kick.com'],
  Games: ['roblox.com', 'minecraft.net', 'coolmathgames.com', 'poki.com', 'crazygames.com', 'miniclip.com', 'friv.com',
    'epicgames.com', 'fortnite.com', 'steampowered.com', 'store.steampowered.com', 'itch.io', 'agame.com', 'y8.com', 'kongregate.com',
    'armorgames.com', 'addictinggames.com', 'slither.io', 'krunker.io', 'shellshock.io', 'chess.com', 'lichess.org', 'geoguessr.com'],
  Social: ['tiktok.com', 'instagram.com', 'facebook.com', 'snapchat.com', 'x.com', 'twitter.com', 'reddit.com', 'pinterest.com',
    'tumblr.com', 'threads.net', 'bsky.app', 'linkedin.com', 'be.real', 'quora.com', 'wattpad.com'],
  Chat: ['discord.com', 'discord.gg', 'web.whatsapp.com', 'whatsapp.com', 'messenger.com', 'telegram.org', 'web.telegram.org',
    'omegle.com', 'chatroulette.com', 'kik.com', 'groupme.com'],
  Shopping: ['amazon.com', 'ebay.com', 'walmart.com', 'target.com', 'etsy.com', 'shein.com', 'temu.com', 'aliexpress.com',
    'bestbuy.com', 'nike.com', 'stockx.com', 'wish.com'],
  Proxy: ['hide.me', 'hidemy.name', 'kproxy.com', 'proxysite.com', 'croxyproxy.com', 'hidester.com', 'whoer.net', '4everproxy.com',
    'blockaway.net', 'proxyium.com', 'nordvpn.com', 'expressvpn.com', 'protonvpn.com', 'windscribe.com', 'tunnelbear.com',
    'browserling.com', 'now.gg', 'xbox.com/play'],
  Gambling: ['draftkings.com', 'fanduel.com', 'betmgm.com', 'caesars.com', 'pokerstars.com', 'bet365.com', 'stake.com', 'stake.us',
    'chumbacasino.com', 'luckyland.com', 'betrivers.com', 'roobet.com', 'bovada.lv'],
  Adult: ['pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'onlyfans.com', 'chaturbate.com', 'redtube.com', 'youporn.com',
    'stripchat.com', 'spankbang.com', 'rule34.xxx', 'nhentai.net']
};

// These categories are always blocked and cannot be switched off in any policy.
export const FIXED = ['Proxy', 'Gambling', 'Adult'];

const index = new Map();
for (const [cat, list] of Object.entries(CATEGORIES)) for (const d of list) index.set(d.split('/')[0], cat);

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

export function categoryOf(hostOrUrl) {
  let h = hostOrUrl.includes('://') ? hostOf(hostOrUrl) : hostOrUrl.toLowerCase().replace(/^www\./, '');
  while (h) {
    if (index.has(h)) return index.get(h);
    const i = h.indexOf('.');
    if (i < 0) break;
    h = h.slice(i + 1);
  }
  return 'Uncategorized';
}

export function domainsFor(cats) {
  return [...new Set(cats.flatMap(c => (CATEGORIES[c] || []).map(d => d.split('/')[0])))];
}
