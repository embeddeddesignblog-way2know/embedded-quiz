/* Embedded Hardware Quiz: 100 levels, 10 questions, 15 s each, 8/10 to pass.
   Progress is saved in the signed-in user's own Google Drive (hidden app folder). */
(function () {
  'use strict';
  var root = document.getElementById('ehq');
  if (!root) return;

  var CFG = {
    clientId: root.getAttribute('data-client-id') || '',
    questionsUrl: root.getAttribute('data-questions') || '',
    statsUrl: root.getAttribute('data-stats') || '',
    demo: root.getAttribute('data-demo') === '1',
    perLevel: 10, pass: 8, seconds: 15, file: 'embedded-quiz-progress.json',
    scope: 'https://www.googleapis.com/auth/drive.appdata',
    idleLimit: 3 // pause after this many timeouts in a row with no answer given
  };

  var bank = null, token = null, tokenEnds = 0, tokenClient = null, user = null, fileId = null;
  var prog = blank(), seen = {}, run = null, timer = null, idle = 0, dirty = false, saving = false, syncText = '', choose = false, stats = null, sent = '', player = null;

  function blank() { return { v: 1, best: {} }; }
  function unlocked() { var n = 1; while (n < 100 && (prog.best[n] || 0) >= CFG.pass) n++; return n; }
  function passed() { return Object.keys(prog.best).filter(function (k) { return prog.best[k] >= CFG.pass; }).length; }
  function merge(a, b) {
    var out = blank();
    [a, b].forEach(function (p) {
      if (!p || typeof p.best !== 'object' || !p.best) return;
      Object.keys(p.best).forEach(function (k) {
        var n = +k, s = +p.best[k];
        if (n >= 1 && n <= 100 && s >= 0 && s <= CFG.perLevel) out.best[n] = Math.max(out.best[n] || 0, s);
      });
    });
    return out;
  }
  function shuffle(a) {
    for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(text, fn, cls) { var b = el('button', cls || 'ehq-btn', text); b.type = 'button'; b.onclick = fn; return b; }
  function screen() { root.textContent = ''; var s = el('div', 'ehq'); root.appendChild(s); return s; }

  /* ---------- local copy, kept per Google account ---------- */
  function key() { return 'ehq:' + (user ? user.id : 'demo'); }
  function loadLocal() { try { return JSON.parse(localStorage.getItem(key())); } catch (e) { return null; } }
  function saveLocal() { try { localStorage.setItem(key(), JSON.stringify(prog)); } catch (e) { /* storage blocked */ } }

  /* ---------- Google sign-in and Drive ---------- */
  function loadScript(src) {
    return new Promise(function (ok, bad) {
      var s = document.createElement('script'); s.src = src; s.async = true; s.onload = ok;
      s.onerror = function () { bad(new Error('Could not load Google sign-in.')); };
      document.head.appendChild(s);
    });
  }
  function initGoogle() {
    return (window.google && google.accounts && google.accounts.oauth2 ? Promise.resolve() : loadScript('https://accounts.google.com/gsi/client'));
  }
  function signIn() { // must be called from a click
    return new Promise(function (ok, bad) {
      if (!tokenClient) {
        tokenClient = google.accounts.oauth2.initTokenClient({ client_id: CFG.clientId, scope: CFG.scope, callback: function () {} });
      }
      tokenClient.callback = function (r) {
        if (r.error) return bad(new Error('Google sign-in failed: ' + r.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, CFG.scope)) return bad(new Error('Please allow access so your progress can be saved.'));
        choose = false; token = r.access_token; tokenEnds = Date.now() + (r.expires_in - 60) * 1000; ok();
      };
      tokenClient.error_callback = function () { bad(new Error('The sign-in window was closed or blocked. Please try again.')); };
      tokenClient.requestAccessToken({ prompt: choose ? 'select_account' : '' });
    });
  }
  function api(url, opt) {
    if (!token || Date.now() > tokenEnds) { token = null; return Promise.reject(new Error('auth')); }
    opt = opt || {}; opt.headers = Object.assign({ Authorization: 'Bearer ' + token }, opt.headers || {});
    return fetch(url, opt).then(function (r) {
      if (r.status === 401) { token = null; throw new Error('auth'); }
      if (!r.ok) throw new Error('Drive error ' + r.status);
      return r.json();
    });
  }
  var DRIVE = 'https://www.googleapis.com/drive/v3/', UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  function fetchUser() {
    return api(DRIVE + 'about?fields=user(displayName,emailAddress,permissionId)').then(function (r) {
      return { id: r.user.permissionId, name: r.user.displayName || r.user.emailAddress, email: r.user.emailAddress };
    });
  }
  function pull() {
    var q = encodeURIComponent("name='" + CFG.file + "'");
    return api(DRIVE + 'files?spaces=appDataFolder&orderBy=modifiedTime%20desc&fields=files(id)&q=' + q).then(function (r) {
      if (!r.files.length) return null;
      fileId = r.files[0].id;
      return api(DRIVE + 'files/' + fileId + '?alt=media');
    });
  }
  function push() {
    var body = JSON.stringify(prog);
    if (fileId) return api(UPLOAD + '/' + fileId + '?uploadType=media', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: body });
    var b = 'ehqboundary', meta = JSON.stringify({ name: CFG.file, parents: ['appDataFolder'] });
    return api(UPLOAD + '?uploadType=multipart&fields=id', {
      method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b },
      body: '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + b + '\r\nContent-Type: application/json\r\n\r\n' + body + '\r\n--' + b + '--'
    }).then(function (r) { fileId = r.id; });
  }
  function sync() { // read, merge, write, so two devices never overwrite each other's levels
    if (CFG.demo) { setSync('Preview: saved in this browser only'); return Promise.resolve(); }
    dirty = true;
    if (saving) return Promise.resolve();
    saving = true; dirty = false; setSync('Saving to Google Drive\u2026');
    return pull().then(function (remote) { prog = merge(prog, remote); saveLocal(); return push(); })
      .then(function () { saving = false; setSync('Saved to Google Drive'); if (dirty) return sync(); })
      .catch(function (e) {
        saving = false; dirty = true;
        setSync(e.message === 'auth' ? 'Google session ended. Progress is saved in this browser.' : 'Drive is unreachable. Progress is saved in this browser.', true);
      });
  }
  function setSync(t, retry) {
    syncText = t; var s = root.querySelector('.ehq-sync'); if (!s) return;
    s.textContent = t + ' ';
    if (retry) s.appendChild(btn('Reconnect', function () { (token ? Promise.resolve() : signIn()).then(connect).catch(function (e) { setSync(e.message, true); }); }, 'ehq-link'));
  }
  function connect() { // after any sign-in: identify the account, then load its progress
    return fetchUser().then(function (u) {
      if (!user || user.id !== u.id) { var had = user; user = u; fileId = null; seen = {}; prog = merge(loadLocal(), null); if (had && !run) home(); }
      return sync();
    }).then(function () { if (passed()) report();
    });
  }
  function signOut() {
    stop(); token = null; choose = true; user = null; fileId = null; prog = blank(); seen = {}; run = null; login();
  }

  /* ---------- player counter (totals only; no name, email or answers are sent) ---------- */
  var ZONES = 'AD=Europe/Andorra;AE=Asia/Dubai;AF=Asia/Kabul;AG=America/Antigua;AI=America/Anguilla;AL=Europe/Tirane;AM=Asia/Yerevan;AO=Africa/Luanda;AQ=Antarctica/Casey,Davis,DumontDUrville,Mawson,McMurdo,Palmer,Rothera,South_Pole,Syowa,Troll,Vostok;AR=America/Argentina/Buenos_Aires,Argentina/Catamarca,Argentina/ComodRivadavia,Argentina/Cordoba,Argentina/Jujuy,Argentina/La_Rioja,Argentina/Mendoza,Argentina/Rio_Gallegos,Argentina/Salta,Argentina/San_Juan,Argentina/San_Luis,Argentina/Tucuman,Argentina/Ushuaia,Buenos_Aires,Catamarca,Cordoba,Jujuy,Mendoza,Rosario;AS=Pacific/Pago_Pago,Samoa|US/Samoa;AT=Europe/Vienna;AU=Antarctica/Macquarie|Australia/ACT,Adelaide,Brisbane,Broken_Hill,Canberra,Currie,Darwin,Eucla,Hobart,LHI,Lindeman,Lord_Howe,Melbourne,NSW,North,Perth,Queensland,South,Sydney,Tasmania,Victoria,West,Yancowinna;AW=America/Aruba;AX=Europe/Mariehamn;AZ=Asia/Baku;BA=Europe/Sarajevo;BB=America/Barbados;BD=Asia/Dacca,Dhaka;BE=Europe/Brussels;BF=Africa/Ouagadougou;BG=Europe/Sofia;BH=Asia/Bahrain;BI=Africa/Bujumbura;BJ=Africa/Porto-Novo;BL=America/St_Barthelemy;BM=Atlantic/Bermuda;BN=Asia/Brunei;BO=America/La_Paz;BQ=America/Kralendijk;BR=America/Araguaina,Bahia,Belem,Boa_Vista,Campo_Grande,Cuiaba,Eirunepe,Fortaleza,Maceio,Manaus,Noronha,Porto_Acre,Porto_Velho,Recife,Rio_Branco,Santarem,Sao_Paulo|Brazil/Acre,DeNoronha,East,West;BS=America/Nassau;BT=Asia/Thimbu,Thimphu;BW=Africa/Gaborone;BY=Europe/Minsk;BZ=America/Belize;CA=America/Atikokan,Blanc-Sablon,Cambridge_Bay,Coral_Harbour,Creston,Dawson,Dawson_Creek,Edmonton,Fort_Nelson,Glace_Bay,Goose_Bay,Halifax,Inuvik,Iqaluit,Moncton,Montreal,Nipigon,Pangnirtung,Rainy_River,Rankin_Inlet,Regina,Resolute,St_Johns,Swift_Current,Thunder_Bay,Toronto,Vancouver,Whitehorse,Winnipeg,Yellowknife|Canada/Atlantic,Central,Eastern,Mountain,Newfoundland,Pacific,Saskatchewan,Yukon;CC=Indian/Cocos;CD=Africa/Kinshasa,Lubumbashi;CF=Africa/Bangui;CG=Africa/Brazzaville;CH=Europe/Zurich;CI=Africa/Abidjan;CK=Pacific/Rarotonga;CL=America/Coyhaique,Punta_Arenas,Santiago|Chile/Continental,EasterIsland|Pacific/Easter;CM=Africa/Douala;CN=Asia/Chongqing,Chungking,Harbin,Kashgar,Shanghai,Urumqi;CO=America/Bogota;CR=America/Costa_Rica;CU=America/Havana;CV=Atlantic/Cape_Verde;CW=America/Curacao;CX=Indian/Christmas;CY=Asia/Famagusta,Nicosia|Europe/Nicosia;CZ=Europe/Prague;DE=Europe/Berlin,Busingen;DJ=Africa/Djibouti;DK=Europe/Copenhagen;DM=America/Dominica;DO=America/Santo_Domingo;DZ=Africa/Algiers;EC=America/Guayaquil|Pacific/Galapagos;EE=Europe/Tallinn;EG=Africa/Cairo;EH=Africa/El_Aaiun;ER=Africa/Asmara,Asmera;ES=Africa/Ceuta|Atlantic/Canary|Europe/Madrid;ET=Africa/Addis_Ababa;FI=Europe/Helsinki;FJ=Pacific/Fiji;FK=Atlantic/Stanley;FM=Pacific/Chuuk,Kosrae,Pohnpei,Ponape,Truk,Yap;FO=Atlantic/Faeroe,Faroe;FR=Europe/Paris;GA=Africa/Libreville;GB=Europe/Belfast,London;GD=America/Grenada;GE=Asia/Tbilisi;GF=America/Cayenne;GG=Europe/Guernsey;GH=Africa/Accra;GI=Europe/Gibraltar;GL=America/Danmarkshavn,Godthab,Nuuk,Scoresbysund,Thule;GM=Africa/Banjul;GN=Africa/Conakry;GP=America/Guadeloupe;GQ=Africa/Malabo;GR=Europe/Athens;GS=Atlantic/South_Georgia;GT=America/Guatemala;GU=Pacific/Guam;GW=Africa/Bissau;GY=America/Guyana;HK=Asia/Hong_Kong;HN=America/Tegucigalpa;HR=Europe/Zagreb;HT=America/Port-au-Prince;HU=Europe/Budapest;ID=Asia/Jakarta,Jayapura,Makassar,Pontianak,Ujung_Pandang;IE=Europe/Dublin;IL=Asia/Jerusalem,Tel_Aviv;IM=Europe/Isle_of_Man;IN=Asia/Calcutta,Kolkata;IO=Indian/Chagos;IQ=Asia/Baghdad;IR=Asia/Tehran;IS=Atlantic/Reykjavik;IT=Europe/Rome;JE=Europe/Jersey;JM=America/Jamaica;JO=Asia/Amman;JP=Asia/Tokyo;KE=Africa/Nairobi;KG=Asia/Bishkek;KH=Asia/Phnom_Penh;KI=Pacific/Enderbury,Kanton,Kiritimati,Tarawa;KM=Indian/Comoro;KN=America/St_Kitts;KP=Asia/Pyongyang;KR=Asia/Seoul;KW=Asia/Kuwait;KY=America/Cayman;KZ=Asia/Almaty,Aqtau,Aqtobe,Atyrau,Oral,Qostanay,Qyzylorda;LA=Asia/Vientiane;LB=Asia/Beirut;LC=America/St_Lucia;LI=Europe/Vaduz;LK=Asia/Colombo;LR=Africa/Monrovia;LS=Africa/Maseru;LT=Europe/Vilnius;LU=Europe/Luxembourg;LV=Europe/Riga;LY=Africa/Tripoli;MA=Africa/Casablanca;MC=Europe/Monaco;MD=Europe/Chisinau,Tiraspol;ME=Europe/Podgorica;MF=America/Marigot;MG=Indian/Antananarivo;MH=Pacific/Kwajalein,Majuro;MK=Europe/Skopje;ML=Africa/Bamako,Timbuktu;MM=Asia/Rangoon,Yangon;MN=Asia/Choibalsan,Hovd,Ulaanbaatar,Ulan_Bator;MO=Asia/Macao,Macau;MP=Pacific/Saipan;MQ=America/Martinique;MR=Africa/Nouakchott;MS=America/Montserrat;MT=Europe/Malta;MU=Indian/Mauritius;MV=Indian/Maldives;MW=Africa/Blantyre;MX=America/Bahia_Banderas,Cancun,Chihuahua,Ciudad_Juarez,Ensenada,Hermosillo,Matamoros,Mazatlan,Merida,Mexico_City,Monterrey,Ojinaga,Santa_Isabel,Tijuana|Mexico/BajaNorte,BajaSur,General;MY=Asia/Kuala_Lumpur,Kuching;MZ=Africa/Maputo;NA=Africa/Windhoek;NC=Pacific/Noumea;NE=Africa/Niamey;NF=Pacific/Norfolk;NG=Africa/Lagos;NI=America/Managua;NL=Europe/Amsterdam;NO=Atlantic/Jan_Mayen|Europe/Oslo;NP=Asia/Kathmandu,Katmandu;NR=Pacific/Nauru;NU=Pacific/Niue;NZ=Pacific/Auckland,Chatham;OM=Asia/Muscat;PA=America/Panama;PE=America/Lima;PF=Pacific/Gambier,Marquesas,Tahiti;PG=Pacific/Bougainville,Port_Moresby;PH=Asia/Manila;PK=Asia/Karachi;PL=Europe/Warsaw;PM=America/Miquelon;PN=Pacific/Pitcairn;PR=America/Puerto_Rico;PS=Asia/Gaza,Hebron;PT=Atlantic/Azores,Madeira|Europe/Lisbon;PW=Pacific/Palau;PY=America/Asuncion;QA=Asia/Qatar;RE=Indian/Reunion;RO=Europe/Bucharest;RS=Europe/Belgrade;RU=Asia/Anadyr,Barnaul,Chita,Irkutsk,Kamchatka,Khandyga,Krasnoyarsk,Magadan,Novokuznetsk,Novosibirsk,Omsk,Sakhalin,Srednekolymsk,Tomsk,Ust-Nera,Vladivostok,Yakutsk,Yekaterinburg|Europe/Astrakhan,Kaliningrad,Kirov,Moscow,Samara,Saratov,Ulyanovsk,Volgograd;RW=Africa/Kigali;SA=Asia/Riyadh;SB=Pacific/Guadalcanal;SC=Indian/Mahe;SD=Africa/Khartoum;SE=Europe/Stockholm;SG=Asia/Singapore;SH=Atlantic/St_Helena;SI=Europe/Ljubljana;SJ=Arctic/Longyearbyen;SK=Europe/Bratislava;SL=Africa/Freetown;SM=Europe/San_Marino;SN=Africa/Dakar;SO=Africa/Mogadishu;SR=America/Paramaribo;SS=Africa/Juba;ST=Africa/Sao_Tome;SV=America/El_Salvador;SX=America/Lower_Princes;SY=Asia/Damascus;SZ=Africa/Mbabane;TC=America/Grand_Turk;TD=Africa/Ndjamena;TF=Indian/Kerguelen;TG=Africa/Lome;TH=Asia/Bangkok;TJ=Asia/Dushanbe;TK=Pacific/Fakaofo;TL=Asia/Dili;TM=Asia/Ashgabat,Ashkhabad;TN=Africa/Tunis;TO=Pacific/Tongatapu;TR=Asia/Istanbul|Europe/Istanbul;TT=America/Port_of_Spain;TV=Pacific/Funafuti;TW=Asia/Taipei;TZ=Africa/Dar_es_Salaam;UA=Europe/Kiev,Kyiv,Simferopol,Uzhgorod,Zaporozhye;UG=Africa/Kampala;UM=Pacific/Midway,Wake;US=America/Adak,Anchorage,Atka,Boise,Chicago,Denver,Detroit,Fort_Wayne,Indiana/Indianapolis,Indiana/Knox,Indiana/Marengo,Indiana/Petersburg,Indiana/Tell_City,Indiana/Vevay,Indiana/Vincennes,Indiana/Winamac,Indianapolis,Juneau,Kentucky/Louisville,Kentucky/Monticello,Knox_IN,Los_Angeles,Louisville,Menominee,Metlakatla,New_York,Nome,North_Dakota/Beulah,North_Dakota/Center,North_Dakota/New_Salem,Phoenix,Shiprock,Sitka,Yakutat|Pacific/Honolulu,Johnston|US/Alaska,Aleutian,Arizona,Central,East-Indiana,Eastern,Hawaii,Indiana-Starke,Michigan,Mountain,Pacific;UY=America/Montevideo;UZ=Asia/Samarkand,Tashkent;VA=Europe/Vatican;VC=America/St_Vincent;VE=America/Caracas;VG=America/Tortola;VI=America/St_Thomas,Virgin;VN=Asia/Ho_Chi_Minh,Saigon;VU=Pacific/Efate;WF=Pacific/Wallis;WS=Pacific/Apia;YE=Asia/Aden;YT=Indian/Mayotte;ZA=Africa/Johannesburg;ZM=Africa/Lusaka;ZW=Africa/Harare';
  function country() { // from the device's time zone, so no location or IP lookup is needed
    var tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* unknown */ }
    var cut = tz.indexOf('/'), area = tz.slice(0, cut), place = tz.slice(cut + 1), found = '';
    if (cut < 1) return '';
    ZONES.split(';').some(function (c) {
      return c.slice(3).split('|').some(function (a) {
        var k = a.indexOf('/');
        if (a.slice(0, k) === area && a.slice(k + 1).split(',').indexOf(place) >= 0) { found = c.slice(0, 2); return true; }
        return false;
      });
    });
    return found;
  }
  function playerId() { // one-way scramble of the Google account number
    if (player && player.of === user.id) return Promise.resolve(player.id);
    var of = user.id;
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode('embedded-quiz:' + of)).then(function (b) {
      player = { of: of, id: Array.prototype.map.call(new Uint8Array(b), function (x) { return ('0' + x.toString(16)).slice(-2); }).join('') };
      return player.id;
    });
  }
  function gotStats(s) {
    if (!s || !Array.isArray(s.bands) || s.bands.length !== 10) return;
    stats = s; showStats();
  }
  function loadStats() {
    if (!CFG.statsUrl) return;
    fetch(CFG.statsUrl).then(function (r) { return r.json(); }).then(gotStats).catch(function () { /* the quiz works without totals */ });
  }
  function report() {
    if (!CFG.statsUrl || CFG.demo || !user) return;
    var level = unlocked(), done = passed() === 100, state = user.id + ':' + level + ':' + done;
    if (sent === state) return;
    sent = state;
    playerId().then(function (id) {
      return fetch(CFG.statsUrl, { method: 'POST', body: JSON.stringify({ id: id, country: country(), level: level, done: done }) });
    }).then(function (r) { return r.json(); }).then(function (s) { if (s.error) throw new Error(s.error); gotStats(s); })
      .catch(function () { if (sent === state) sent = ''; }); // tried again at the next level start or finish
  }
  function showStats() {
    var box = root.querySelector('.ehq-stats'); if (!box || !stats) return;
    box.textContent = '';
    box.appendChild(el('h3', '', 'Players so far' + (CFG.demo ? ' (sample numbers)' : '')));
    var top = el('dl', 'ehq-totals');
    function item(list, label, n) { var d = el('div'); d.appendChild(el('dt', '', label)); d.appendChild(el('dd', '', Number(n || 0).toLocaleString())); list.appendChild(d); }
    item(top, 'Players attempted', stats.players); item(top, 'Countries', stats.countries);
    item(top, 'Highest level reached', stats.top); item(top, 'Completed all 100', stats.done);
    box.appendChild(top);
    box.appendChild(el('h4', '', 'Players at each stage'));
    var g = el('dl', 'ehq-bands');
    stats.bands.forEach(function (n, i) { item(g, 'Levels ' + (i * 10 + 1) + '\u2013' + (i * 10 + 10), n); });
    box.appendChild(g);
  }
  function statsBox(s) { s.appendChild(el('div', 'ehq-stats')); showStats(); }

  /* ---------- screens ---------- */
  function login(msg) {
    var s = screen();
    s.appendChild(el('h2', '', 'Embedded Hardware Quiz'));
    s.appendChild(el('p', '', '100 levels, 10 questions each, ' + CFG.seconds + ' seconds per question. Get 8 right to unlock the next level. If the timer runs out, the level restarts with new questions.'));
    var b = btn('Sign in with Google', function () {
      b.disabled = true;
      signIn().then(connect).then(home).catch(function (e) { login(e.message === 'auth' ? 'Please sign in again.' : e.message); });
    });
    s.appendChild(b);
    s.appendChild(el('p', 'ehq-note', 'Your progress is saved in a private app folder in your own Google Drive. The quiz cannot see your other files.' + (CFG.statsUrl ? ' For the player totals, we also store your level, your country and a scrambled ID, never your name or email.' : '')));
    if (msg) { var m = el('p', 'ehq-err', msg); m.setAttribute('role', 'alert'); s.appendChild(m); }
    statsBox(s);
  }

  function home() {
    stop(); run = null; idle = 0;
    var s = screen(), top = unlocked(), head = el('div', 'ehq-head'), done = passed();
    var l = el('div'); l.appendChild(el('h2', '', done === 100 ? 'All 100 levels passed' : 'Level ' + top));
    l.appendChild(el('p', 'ehq-note', done + ' of 100 levels passed' + (user ? ' \u00b7 ' + user.email : '')));
    head.appendChild(l); head.appendChild(btn(done === 100 ? 'Play level 100' : 'Start level ' + top, function () { start(top); }));
    s.appendChild(head);
    var g = el('div', 'ehq-map');
    for (var i = 1; i <= 100; i++) (function (n) {
      var ok = (prog.best[n] || 0) >= CFG.pass, b = btn(String(n), function () { start(n); }, 'ehq-pad' + (ok ? ' done' : n === top ? ' now' : ''));
      b.disabled = n > top;
      b.setAttribute('aria-label', 'Level ' + n + (ok ? ', passed with ' + prog.best[n] + ' of 10' : n > top ? ', locked' : ', next to play'));
      g.appendChild(b);
    })(i);
    s.appendChild(g); foot(s); statsBox(s);
  }
  function foot(s) {
    var f = el('div', 'ehq-foot'); var y = el('span', 'ehq-sync', syncText); y.setAttribute('role', 'status'); f.appendChild(y);
    if (user) f.appendChild(btn('Sign out', signOut, 'ehq-link'));
    s.appendChild(f);
    if (dirty && !saving && !CFG.demo) setSync(syncText, true);
  }

  function draw(level) { // unseen questions first, so a restart brings new ones
    var pool = bank[level - 1], used = seen[level] || [];
    var fresh = shuffle(pool.map(function (_, i) { return i; }).filter(function (i) { return used.indexOf(i) < 0; }));
    var pick = fresh.slice(0, CFG.perLevel);
    if (pick.length < CFG.perLevel) {
      var recent = used.slice(-CFG.perLevel);
      var old = shuffle(used.filter(function (i) { return recent.indexOf(i) < 0; })).concat(shuffle(recent.slice()));
      pick = pick.concat(old.slice(0, CFG.perLevel - pick.length)); used = [];
    }
    seen[level] = used.concat(pick);
    return shuffle(pick).map(function (i) {
      var q = pool[i];
      return { q: q[0], opts: shuffle(q[1].map(function (t, k) { return { t: t, ok: k === q[2] }; })) };
    });
  }
  function start(level) { stop(); run = { level: level, qs: draw(level), i: 0, score: 0, open: false }; report(); ask(); }
  function stop() { if (timer) { clearInterval(timer); clearTimeout(timer); timer = null; } if (run) run.open = false; }
  function later(fn, ms) { timer = setTimeout(fn, ms); }

  function ask() {
    var r = run, q = r.qs[r.i], s = screen();
    var h = el('div', 'ehq-head'); h.appendChild(el('strong', '', 'Level ' + r.level + ' \u00b7 Question ' + (r.i + 1) + ' of ' + CFG.perLevel));
    h.appendChild(el('span', '', r.score + ' correct')); s.appendChild(h);
    var clock = el('div', 'ehq-clock', mmss(CFG.seconds)); clock.setAttribute('role', 'timer'); s.appendChild(clock);
    var t = el('h3', '', q.q); t.tabIndex = -1; s.appendChild(t);
    var box = el('div', 'ehq-opts');
    q.opts.forEach(function (o, k) {
      var b = btn('', function () { answer(k); }, 'ehq-opt'); b.appendChild(el('b', '', 'ABCD'[k])); b.appendChild(el('span', '', o.t)); box.appendChild(b);
    });
    s.appendChild(box);
    var m = el('p', 'ehq-msg'); m.setAttribute('aria-live', 'polite'); s.appendChild(m);
    s.appendChild(btn('Quit level', home, 'ehq-link'));
    t.focus({ preventScroll: true });
    r.open = true; var end = Date.now() + CFG.seconds * 1000;
    timer = setInterval(function () {
      var left = end - Date.now();
      clock.textContent = mmss(Math.max(0, Math.ceil(left / 1000)));
      clock.className = 'ehq-clock' + (left <= 5000 ? ' low' : '');
      if (left <= 0) timeout();
    }, 100);
  }
  function mmss(n) { return '00:' + (n < 10 ? '0' : '') + n; }
  function reveal(k) {
    var bs = root.querySelectorAll('.ehq-opt');
    run.qs[run.i].opts.forEach(function (o, j) { bs[j].disabled = true; if (o.ok) bs[j].className += ' right'; else if (j === k) bs[j].className += ' wrong'; });
  }
  function answer(k) {
    if (!run || !run.open) return;
    stop(); idle = 0; var ok = run.qs[run.i].opts[k].ok; if (ok) run.score++;
    reveal(k); root.querySelector('.ehq-msg').textContent = ok ? 'Correct' : 'Not quite. The right answer is highlighted.';
    later(function () { run.i++; if (run.i < CFG.perLevel) ask(); else finish(); }, ok ? 700 : 1800);
  }
  function timeout() {
    stop(); idle++; reveal(-1); var level = run.level;
    if (idle >= CFG.idleLimit) {
      root.querySelector('.ehq-msg').textContent = 'Paused after ' + CFG.idleLimit + ' timeouts in a row.';
      root.querySelector('.ehq-msg').appendChild(btn('Continue', function () { idle = 0; start(level); }, 'ehq-link')); return;
    }
    root.querySelector('.ehq-msg').textContent = 'Time is up. Restarting level ' + level + ' with new questions\u2026';
    later(function () { start(level); }, 2000);
  }
  function finish() {
    var lv = run.level, sc = run.score, ok = sc >= CFG.pass; run = null; timer = null;
    if (sc > (prog.best[lv] || 0)) { prog.best[lv] = sc; saveLocal(); sync(); }
    report();
    var s = screen();
    s.appendChild(el('h2', '', ok ? 'Level ' + lv + ' passed' : 'Level ' + lv + ' not passed yet'));
    s.appendChild(el('p', '', 'You got ' + sc + ' of ' + CFG.perLevel + '.' + (ok ? '' : ' You need ' + CFG.pass + ' to move on.')));
    if (ok && lv < 100) s.appendChild(btn('Start level ' + (lv + 1), function () { start(lv + 1); }));
    if (!ok) s.appendChild(btn('Try again with new questions', function () { start(lv); }));
    s.appendChild(btn('All levels', home, 'ehq-link')); foot(s);
  }

  document.addEventListener('keydown', function (e) {
    if (!run || !run.open || e.ctrlKey || e.metaKey || e.altKey) return;
    var k = '1234'.indexOf(e.key); if (k < 0) k = 'abcd'.indexOf(e.key.toLowerCase());
    if (k >= 0 && e.key.length === 1) { e.preventDefault(); answer(k); }
  });

  /* ---------- styles, limited to the quiz ---------- */
  var css = '.ehq{--g:#0e5a43;--c:#a9561f;--ink:#17241f;--line:#cfd9d4;font-family:inherit;color:var(--ink);background:#fff;border:1px solid var(--line);border-radius:6px;padding:20px;max-width:760px;margin:0 auto;line-height:1.5;box-sizing:border-box}' +
    '.ehq *{box-sizing:border-box}.ehq h2{margin:0 0 6px;font-size:26px;line-height:1.2;color:var(--ink)}.ehq h3{margin:10px 0 16px;font-size:21px;line-height:1.35;min-height:2.7em;outline:0;color:var(--ink)}.ehq p{margin:0 0 14px}' +
    '.ehq button{font:inherit;cursor:pointer}.ehq button:focus-visible{outline:3px solid var(--c);outline-offset:2px}.ehq-btn{background:var(--g);color:#fff;border:0;border-radius:4px;padding:11px 18px;font-weight:700}.ehq-btn:hover{background:#0a4533}.ehq-btn:disabled{opacity:.6}' +
    '.ehq .ehq-link{background:none;border:0;color:var(--g);text-decoration:underline;padding:8px 6px}.ehq .ehq-note,.ehq-foot{font-size:14px;color:#4d5f57}.ehq .ehq-note{margin:12px 0 0}.ehq .ehq-err{color:#a11d1d;margin-top:12px}' +
    '.ehq-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.ehq-head .ehq-note{margin:0!important}.ehq-foot{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:16px}' +
    '.ehq-map{display:grid;grid-template-columns:repeat(10,1fr);gap:8px;margin-top:18px}.ehq-pad{aspect-ratio:1;border-radius:50%;border:2px solid var(--line);background:#fff;color:#62716a;padding:0;font-variant-numeric:tabular-nums}.ehq-pad.done{background:var(--g);border-color:var(--g);color:#fff}.ehq-pad.now{border:4px solid var(--c);color:var(--ink);font-weight:700}.ehq-pad:disabled{cursor:not-allowed}' +
    '.ehq-clock{width:max-content;margin:16px auto 6px;padding:6px 18px;border:2px solid var(--g);border-radius:6px;color:var(--g);font-size:34px;line-height:1.2;font-weight:700;font-variant-numeric:tabular-nums}.ehq-clock.low{color:#b3261e;border-color:#b3261e}' +
    '.ehq-opts{display:grid;grid-template-columns:1fr 1fr;gap:10px}.ehq-opt{display:flex;gap:10px;text-align:left;align-items:center;min-height:58px;padding:10px 12px;background:#fff;color:var(--ink);border:2px solid var(--line);border-radius:4px}.ehq-opt b{color:var(--c)}.ehq-opt:not(:disabled):hover{border-color:var(--g)}.ehq-opt.right{border-color:var(--g);background:#e2f2eb;font-weight:700}.ehq-opt.wrong{border-color:#b3261e;background:#fbe9e7}.ehq .ehq-msg{min-height:1.5em;margin:14px 0 4px;font-weight:700}' +
    '#ehq h2,#ehq h3,#ehq h4{border:0;padding:0}.ehq .ehq-stats:empty{display:none}.ehq .ehq-stats{border-top:1px solid var(--line);margin-top:20px;padding-top:16px}.ehq .ehq-stats h3{min-height:0;margin:0 0 10px;font-size:20px}.ehq .ehq-stats h4{margin:18px 0 8px;font-size:16px;color:var(--ink)}.ehq .ehq-stats dl{display:grid;gap:10px;margin:0}.ehq .ehq-totals{grid-template-columns:repeat(4,1fr)}.ehq .ehq-bands{grid-template-columns:repeat(5,1fr)}.ehq .ehq-stats dl>div{display:flex;flex-direction:column-reverse;justify-content:flex-end}.ehq .ehq-stats dt{font-size:14px;font-weight:400;color:#4d5f57}.ehq .ehq-stats dd{margin:0;font-weight:700;font-size:18px;font-variant-numeric:tabular-nums}.ehq .ehq-totals dd{font-size:28px;line-height:1.2;color:var(--g)}' +
    '@media(max-width:560px){.ehq .ehq-totals,.ehq .ehq-bands{grid-template-columns:1fr 1fr}.ehq{padding:14px}.ehq-opts{grid-template-columns:1fr}.ehq-map{grid-template-columns:repeat(5,1fr)}.ehq h3{font-size:19px}.ehq-opt{min-height:50px}}';
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  /* ---------- boot ---------- */
  screen().appendChild(el('p', '', 'Loading the quiz\u2026'));
  if (CFG.demo) stats = { players: 248, countries: 17, top: 64, done: 0, bands: [171, 39, 18, 11, 5, 3, 1, 0, 0, 0] };
  loadStats();
  (window.EHQ_BANK ? Promise.resolve(window.EHQ_BANK) : fetch(CFG.questionsUrl).then(function (r) { if (!r.ok) throw new Error('The questions could not be loaded.'); return r.json(); }))
    .then(function (b) {
      bank = b;
      if (CFG.demo) { prog = merge(loadLocal(), null); syncText = 'Preview: saved in this browser only'; return home(); }
      if (!/\.apps\.googleusercontent\.com$/.test(CFG.clientId)) throw new Error('Setup needed: add your Google client ID.');
      return initGoogle().then(function () { login(); });
    })
    .catch(function (e) { var s = screen(); s.appendChild(el('p', 'ehq-err', e.message + ' Please reload the page.')); });
})();
