/* UAFLIX — Lampa plugin for uafix.net (personal use).
 *
 * Flow: TMDB card → search on uafix.net → pick the matching page (title,
 * type, year) → read its player iframes (zetvideo.net and/or ashdi.vip) →
 * read the Playerjs config of the chosen player → play the HLS stream in
 * Lampa's own player.
 *
 * Network (checked live, Dec 2026):
 *  - uafix.net, zetvideo.net and ashdi.vip pages send no CORS headers, and
 *    zetvideo also needs a Referer page JS can't set. Lampa on Samsung/LG
 *    is held back by CORS just like a desktop browser (seen on a real TV),
 *    so pages go through our proxy on Vercel (api/proxy.js). Cloudflare
 *    Workers can't be used: uafix.net and ashdi.vip answer 403 to them.
 *  - On Android `native()` goes through Java: no CORS, Referer allowed,
 *    so no proxy at all.
 *  - HLS: zetvideo streams are open to any origin and play directly.
 *    ashdi segments only allow ashdi.vip, so they go through the proxy
 *    too, unless Lampa plays them natively (Android, Tizen player).
 *  - On localhost (dev/server.js) the dev server's /proxy is used instead.
 *
 * Written in ES5: older TV browsers don't run anything newer.
 * V2 scope: movies only. Series are a planned follow-up.
 */
(function () {
    'use strict';

    var VERSION = '2.1.1';
    var DOMAIN = 'uafix.net';
    var BASE = 'https://' + DOMAIN;

    var KEY_PROXY = 'uaflix_proxy2';
    var DEFAULT_PROXY = 'https://lampa-plugin-eta.vercel.app/api/proxy?url=';
    var KEY_MATCH_CACHE = 'uaflix_match_cache';
    var MATCH_TTL = 1000 * 60 * 60 * 24 * 14;
    var MAX_PROBES = 5;
    var OFF = '-';

    function log() {
        var args = Array.prototype.slice.call(arguments);
        args.unshift('[UAFLIX]');
        if (window.console && console.log) console.log.apply(console, args);
    }

    // ---------------------------------------------------------------
    // Network
    // ---------------------------------------------------------------

    function isDev() {
        return /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);
    }

    function devProxy() {
        return window.location.origin + '/proxy?url=';
    }

    // Lampa.Storage.get() returns the default for an empty string, so "off"
    // is spelled '-' in settings.
    function setting(key, def) {
        var v = Lampa.Storage.get(key, def);
        return (!v || v === OFF) ? '' : String(v);
    }

    function hostOf(url) {
        var m = /^https?:\/\/([^\/?#:]+)/i.exec(url || '');
        return m ? m[1].toLowerCase() : '';
    }

    function needsReferer(url) {
        return /(^|\.)zetvideo\.net$/.test(hostOf(url));
    }

    function proxyBase() {
        return isDev() ? devProxy() : setting(KEY_PROXY, DEFAULT_PROXY);
    }

    function route(url) {
        if (!isDev() && Lampa.Platform.is('android')) {
            // Java-side request: no CORS, may carry a Referer.
            return { url: url, headers: needsReferer(url) ? { Referer: BASE + '/' } : null };
        }
        var p = proxyBase();
        return { url: p ? p + encodeURIComponent(url) : url };
    }

    function get(url, onOk, onErr) {
        var r = route(url);
        var params = { dataType: 'text' };
        if (r.headers) params.headers = r.headers;

        log('GET', url, r.url !== url ? '(via ' + hostOf(r.url) + ')' : '');
        try {
            var net = new Lampa.Reguest();
            net.timeout(15000);
            net['native'](r.url, function (text) {
                log('OK', url, 'len=' + (text ? text.length : 0));
                onOk(typeof text === 'string' ? text : String(text || ''));
            }, function (a, b) {
                log('FAIL', url, a && a.status, b);
                onErr('network');
            }, false, params);
        } catch (e) {
            log('THREW', url, e && e.message);
            onErr('network');
        }
    }

    // Native players (Android, Samsung's Tizen player) ignore CORS; the
    // web player (hls.js / <video crossorigin>) needs open CORS headers,
    // which ashdi's segments don't have.
    function nativePlayer() {
        if (isDev()) return false;
        if (Lampa.Platform.is('android')) return true;
        return Lampa.Platform.is('tizen') && Lampa.Storage.field('player') === 'tizen';
    }

    function streamUrl(url) {
        if (!/(^|\.)ashdi\.vip$/.test(hostOf(url)) || nativePlayer()) return url;
        var p = proxyBase();
        return p ? p + encodeURIComponent(url) : url;
    }

    // ---------------------------------------------------------------
    // Parsing uafix.net
    // ---------------------------------------------------------------

    function decodeEntities(s) {
        return (s || '')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&#0?39;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&nbsp;/g, ' ');
    }

    function stripTags(s) {
        return decodeEntities((s || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    }

    // <a class="sres-wrap clearfix" href="URL"> ... <h2>UA title / EN title</h2>
    function parseSearch(html) {
        var out = [];
        var re = /<a class="sres-wrap clearfix" href="([^"]+)">[\s\S]*?<h2>([\s\S]*?)<\/h2>/g;
        var m;
        while ((m = re.exec(html))) {
            out.push({
                url: m[1],
                title: stripTags(m[2]),
                series: m[1].indexOf('/serials/') > -1
            });
        }
        return out;
    }

    // Film page: year, and one iframe per player tab, e.g.
    //   <span class="tabs-link">Дивитись онлайн</span>  → zetvideo.net/vod/31317
    //   <span class="tabs-link">Плеєр #2 (субтитри)</span> → ashdi.vip/vod/175501
    function parsePage(url, html) {
        var year = /itemprop="dateCreated" class="year">(\d{4})</.exec(html);
        var labels = [];
        var lm, lre = /<span class="tabs-link">([\s\S]*?)<\/span>/g;
        while ((lm = lre.exec(html))) labels.push(stripTags(lm[1]));

        var players = [];
        var seen = {};
        var pm, pre = /<iframe[^>]+src="(https?:\/\/(?:[a-z0-9-]+\.)*(zetvideo\.net|ashdi\.vip)\/(vod|serial)\/\d+[^"]*)"/g;
        while ((pm = pre.exec(html))) {
            if (seen[pm[1]]) continue;
            seen[pm[1]] = true;
            players.push({ src: pm[1], host: pm[2], kind: pm[3] });
        }
        // Tab labels line up with player iframes, in page order.
        players.forEach(function (p, i) {
            p.label = (labels.length === players.length && labels[i]) ? labels[i] : ('Плеєр ' + (i + 1));
        });

        // Seen from a non-Ukrainian IP (our proxy runs abroad) the page hides
        // its players behind a trailer, but the og:video:iframe meta still
        // names the main (zetvideo) one.
        if (!players.length) {
            var og = /property="og:video:iframe" content="[^"]*?src='(https?:\/\/(?:[a-z0-9-]+\.)*(zetvideo\.net|ashdi\.vip)\/(vod|serial)\/\d+)'/.exec(html);
            if (og) players.push({ src: og[1], host: og[2], kind: og[3], label: 'Дивитись онлайн' });
        }

        return {
            url: url,
            year: year ? parseInt(year[1], 10) : 0,
            players: players,
            series: players.some(function (p) { return p.kind === 'serial'; }) || url.indexOf('/serials/') > -1
        };
    }

    function loadPage(url, onOk, onErr) {
        get(url, function (html) {
            var info = parsePage(url, html);
            if (!info.players.length) { onErr('no_players'); return; }
            onOk(info);
        }, onErr);
    }

    // Playerjs config inside a /vod/{id} page:
    //   file:"https://…/index.m3u8"  (zetvideo, double quotes)
    //   file:'https://…/index.m3u8'  (ashdi, single quotes)
    //   subtitle:"[Українські]https://…ua.vtt,[Англійські]https://…en.vtt"
    function parsePlayer(html) {
        var file = /\bfile\s*:\s*(["'])(.*?)\1/.exec(html);
        if (!file || !/^https?:\/\//.test(file[2])) return null;

        var poster = /\bposter\s*:\s*(["'])(.*?)\1/.exec(html);
        var sub = /\bsubtitle\s*:\s*(["'])(.*?)\1/.exec(html);
        var subtitles = [];
        if (sub && sub[2]) {
            sub[2].split(',').forEach(function (part) {
                var s = /^\s*\[([^\]]+)\](\S+)/.exec(part);
                if (s) subtitles.push({ label: s[1], url: s[2] });
            });
        }
        return { file: file[2], poster: poster ? poster[2] : '', subtitles: subtitles };
    }

    function resolvePlayer(player, onOk, onErr) {
        get(player.src, function (html) {
            var res = parsePlayer(html);
            if (res) onOk(res);
            else onErr('no_file');
        }, onErr);
    }

    // ---------------------------------------------------------------
    // Matching a TMDB card to a uafix.net page
    // ---------------------------------------------------------------

    function norm(s) {
        return (s || '').toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[^a-z0-9а-яіїєґ]+/g, ' ')
            .trim();
    }

    // Site titles are "UA title / EN title"; first parts of a franchise
    // often carry a trailing " 1" ("Ніколи не здавайся 1").
    function titleVariants(siteTitle) {
        var out = [];
        siteTitle.split(' / ').forEach(function (part) {
            var n = norm(part);
            if (!n) return;
            out.push(n);
            if (/ 1$/.test(n)) out.push(n.replace(/ 1$/, ''));
        });
        return out;
    }

    // 2: a title matches exactly, 1: one contains the other, 0: unrelated.
    function titleScore(cand, wanted) {
        var names = titleVariants(cand.title);
        var best = 0;
        wanted.forEach(function (w) {
            if (!w) return;
            names.forEach(function (n) {
                if (n === w) best = 2;
                else if (best < 1 && (n.indexOf(w) > -1 || w.indexOf(n) > -1)) best = 1;
            });
        });
        return best;
    }

    function cardInfo(movie) {
        var date = movie.release_date || movie.first_air_date || '';
        return {
            id: String(movie.id),
            series: !!(movie.name && !movie.title) || !!movie.first_air_date,
            original: movie.original_title || movie.original_name || '',
            local: movie.title || movie.name || '',
            year: parseInt(date.slice(0, 4), 10) || 0
        };
    }

    // Loads up to MAX_PROBES candidate pages (for their year and players).
    function probe(cands, onDone) {
        var list = cands.slice(0, MAX_PROBES);
        var results = [];
        var left = list.length;
        if (!left) { onDone(results); return; }
        list.forEach(function (c) {
            loadPage(c.url, function (info) {
                results.push({ cand: c, info: info });
                if (--left === 0) onDone(results);
            }, function () {
                if (--left === 0) onDone(results);
            });
        });
    }

    // onResult({auto: {cand, info}} | {choices: [{cand, info}]} | {none: true})
    function match(card, cands, onResult) {
        var wanted = [norm(card.original), norm(card.local)];
        var typed = cands.filter(function (c) { return c.series === card.series; });
        var scored = typed.map(function (c) { return { c: c, s: titleScore(c, wanted) }; });
        var exact = scored.filter(function (x) { return x.s === 2; }).map(function (x) { return x.c; });
        var loose = scored.filter(function (x) { return x.s === 1; }).map(function (x) { return x.c; });
        var pool = exact.length ? exact : (loose.length ? loose : typed);

        if (!pool.length) { onResult({ none: true }); return; }

        probe(pool, function (probed) {
            if (!probed.length) { onResult({ none: true }); return; }

            var sameYear = probed.filter(function (p) { return card.year && p.info.year === card.year; });
            if (sameYear.length === 1) { onResult({ auto: sameYear[0] }); return; }

            if (!sameYear.length && card.year) {
                var near = probed.filter(function (p) { return Math.abs(p.info.year - card.year) === 1; });
                if (near.length === 1 && exact.length) { onResult({ auto: near[0] }); return; }
            }

            if (probed.length === 1 && exact.length) { onResult({ auto: probed[0] }); return; }

            onResult({ choices: sameYear.length > 1 ? sameYear : probed });
        });
    }

    function search(query, onOk, onErr) {
        get(BASE + '/?do=search&subaction=search&story=' + encodeURIComponent(query), function (html) {
            onOk(parseSearch(html));
        }, onErr);
    }

    // Original title first; the Ukrainian title if that finds nothing.
    function searchCard(card, onOk, onErr) {
        var queries = [card.original, card.local].filter(function (q, i, arr) {
            return q && arr.indexOf(q) === i;
        });
        var i = 0;
        (function next() {
            if (i >= queries.length) { onOk([]); return; }
            search(queries[i++], function (list) {
                if (list.length) onOk(list);
                else next();
            }, onErr);
        })();
    }

    // ---------------------------------------------------------------
    // Match cache (TMDB id → page URL)
    // ---------------------------------------------------------------

    var cache = {
        get: function (id) {
            var all = Lampa.Storage.get(KEY_MATCH_CACHE, {}) || {};
            var node = all[id];
            return (node && Date.now() - node.time < MATCH_TTL) ? node.url : null;
        },
        set: function (id, url) {
            var all = Lampa.Storage.get(KEY_MATCH_CACHE, {}) || {};
            if (url) all[id] = { time: Date.now(), url: url };
            else delete all[id];
            var keys = Object.keys(all);
            if (keys.length > 300) {
                keys.sort(function (a, b) { return all[a].time - all[b].time; });
                keys.slice(0, keys.length - 300).forEach(function (k) { delete all[k]; });
            }
            Lampa.Storage.set(KEY_MATCH_CACHE, all);
        },
        clear: function () {
            Lampa.Storage.set(KEY_MATCH_CACHE, {});
        }
    };

    // ---------------------------------------------------------------
    // UI
    // ---------------------------------------------------------------

    function toast(text, technical) {
        if (technical !== undefined) log('error:', text, technical);
        Lampa.Noty.show(text);
    }

    function busy(on) {
        if (on) Lampa.Loading.start(function () { Lampa.Loading.stop(); });
        else Lampa.Loading.stop();
    }

    function select(title, items, onPick) {
        var enabled = Lampa.Controller.enabled().name;
        Lampa.Select.show({
            title: title,
            items: items,
            onSelect: function (item) {
                Lampa.Controller.toggle(enabled);
                onPick(item);
            },
            onBack: function () { Lampa.Controller.toggle(enabled); }
        });
    }

    function play(movie, info, player, res) {
        var title = movie.title || movie.name || '';
        var item = {
            url: streamUrl(res.file),
            title: title + ' — ' + player.label,
            poster: res.poster || '',
            subtitles: res.subtitles,
            // Same key other online plugins use for movies, so the resume
            // position is shared with them.
            timeline: Lampa.Timeline.view(Lampa.Utils.hash(movie.original_title || movie.original_name || title)),
            card: movie
        };
        log('play', item.url);
        Lampa.Player.play(item);
        Lampa.Player.playlist([item]);
        if (Lampa.Favorite && Lampa.Favorite.add) Lampa.Favorite.add('history', movie, 100);
    }

    function openPlayer(movie, info, player) {
        busy(true);
        resolvePlayer(player, function (res) {
            busy(false);
            play(movie, info, player, res);
        }, function (err) {
            busy(false);
            toast('UAFLIX: не вдалося отримати відео (' + player.label + ')', err);
        });
    }

    function openPage(movie, info) {
        if (info.series) {
            toast('UAFLIX: серіали ще не підтримуються в цій версії');
            return;
        }
        var players = info.players.filter(function (p) { return p.kind === 'vod'; });
        if (!players.length) { toast('UAFLIX: на сторінці немає плеєра'); return; }
        if (players.length === 1) { openPlayer(movie, info, players[0]); return; }

        select('UAFLIX — плеєр', players.map(function (p) {
            return { title: p.label, subtitle: p.host, player: p };
        }), function (item) {
            openPlayer(movie, info, item.player);
        });
    }

    function start(movie) {
        var card = cardInfo(movie);
        log('start', card);

        var cachedUrl = cache.get(card.id);
        if (cachedUrl) {
            busy(true);
            loadPage(cachedUrl, function (info) {
                busy(false);
                openPage(movie, info);
            }, function () {
                busy(false);
                cache.set(card.id, null);
                start(movie);
            });
            return;
        }

        if (!card.original && !card.local) { toast('UAFLIX: немає назви для пошуку'); return; }

        busy(true);
        searchCard(card, function (cands) {
            match(card, cands, function (result) {
                busy(false);
                if (result.none) {
                    toast('UAFLIX: не знайдено на ' + DOMAIN);
                    return;
                }
                if (result.auto) {
                    cache.set(card.id, result.auto.cand.url);
                    openPage(movie, result.auto.info);
                    return;
                }
                select('UAFLIX — що відкрити?', result.choices.map(function (p) {
                    return { title: p.cand.title, subtitle: p.info.year ? String(p.info.year) : '', probed: p };
                }), function (item) {
                    cache.set(card.id, item.probed.cand.url);
                    openPage(movie, item.probed.info);
                });
            });
        }, function (err) {
            busy(false);
            toast('UAFLIX: ' + DOMAIN + ' недоступний', err);
        });
    }

    // ---------------------------------------------------------------
    // Button on the movie screen
    // ---------------------------------------------------------------

    var ICON = '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';

    function addButton(render, movie) {
        if (render.find('.view--uaflix').length) return;
        if (!$('#uaflix-style').length) {
            $('<style id="uaflix-style">.view--uaflix span{display:inline !important;opacity:1 !important;width:auto !important;max-width:none !important;}</style>').appendTo('head');
        }
        var btn = $('<div class="full-start__button selector view--uaflix">' + ICON + '<span>UAFLIX</span></div>');
        btn.on('hover:enter', function () { start(movie); });

        var box = render.find('.full-start-new__buttons').eq(0);
        if (!box.length) box = render.find('.full-start__buttons').eq(0);
        if (box.length) box.append(btn);
        else render.find('.full-start-new__title, .full-start__title').eq(0).after(btn);
    }

    // ---------------------------------------------------------------
    // Settings
    // ---------------------------------------------------------------

    function addSettings() {
        Lampa.SettingsApi.addComponent({
            component: 'uaflix',
            name: 'UAFLIX',
            icon: ICON
        });
        Lampa.SettingsApi.addParam({
            component: 'uaflix',
            param: { name: KEY_PROXY, type: 'input', values: '', default: DEFAULT_PROXY, placeholder: DEFAULT_PROXY },
            field: { name: 'Проксі', description: 'Через нього йдуть запити до сайтів (крім Android). "-" — звертатись напряму' }
        });
        Lampa.SettingsApi.addParam({
            component: 'uaflix',
            param: { name: 'uaflix_clear_cache', type: 'static' },
            field: { name: 'Очистити кеш', description: 'Забути, яка сторінка uafix.net відповідає якому фільму' },
            onRender: function (item) {
                item.on('hover:enter', function () {
                    cache.clear();
                    Lampa.Noty.show('UAFLIX: кеш очищено');
                });
            }
        });
    }

    // ---------------------------------------------------------------
    // Boot
    // ---------------------------------------------------------------

    function init() {
        if (window.uaflix_plugin) return;
        window.uaflix_plugin = VERSION;
        log('init v' + VERSION, 'platform=' + Lampa.Storage.get('platform', '?'), isDev() ? '(dev proxy)' : '');

        addSettings();
        Lampa.Listener.follow('full', function (e) {
            if (e.type !== 'complite' || !e.data || !e.data.movie) return;
            addButton(e.object.activity.render(), e.data.movie);
        });
    }

    if (window.appready) init();
    else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') init(); });
})();
