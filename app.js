const $ = (id) => document.getElementById(id);
const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

let player = null;
let isPlaying = false, isShuffle = false, isLoop = false, isSeeking = false, isAd = false;
let progressTimer = null;
let queue = [], currentIndex = -1;
const playedIds = new Set();
let playlist = store.get("my_playlist", []);
let apiKey = store.get("yt_api_key", "");

/* ---------- Utilità ---------- */
function formatTime(sec) {
  if (!sec || isNaN(sec)) return "0:00";
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}
function parseISODuration(iso) {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}
function decodeHTML(s) {
  const t = document.createElement("textarea");
  t.innerHTML = s;
  return t.value;
}
function extractVideoId(input) {
  const m = input.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}
function isLikelySong(title) {
  const blocked = /(full album|album completo|podcast|intervista|interview|1 hour|2 hours|compilation|live concert|concerto|reaction|analisi|spiegazione|trailer|teaser|slowed|reverb|sped up|8d audio|karaoke|instrumental|type beat)/i;
  const nonLatin = /[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0B80-\u0BFF\u0C00-\u0C7F\u4E00-\u9FFF]/;
  return !blocked.test(title) && !nonLatin.test(title);
}
function extractArtistName(track) {
  const title = track.title || "";
  if (title.includes(" - ")) return title.split(" - ")[0].split(/ft\.|feat\.|,|&| x /i)[0].trim();
  return (track.channel || "").replace(/ - Topic$/i, "").replace(/VEVO|Official|Channel|Music|Records|Entertainment/gi, "").trim();
}

/* ---------- Player YouTube ---------- */
function onYouTubeIframeAPIReady() {
  player = new YT.Player("yt-player", {
    height: "200", width: "200",
    playerVars: { playsinline: 1, controls: 0, rel: 0, modestbranding: 1, origin: window.location.origin },
    events: { onStateChange: onPlayerStateChange, onError: onPlayerError }
  });
}

function setPlayIcons(playing) {
  document.querySelectorAll(".js-play").forEach((b) => (b.innerHTML = playing ? ICON_PAUSE : ICON_PLAY));
}

function onPlayerStateChange(e) {
  const S = YT.PlayerState;
  if (e.data === S.PLAYING) {
    isPlaying = true; setPlayIcons(true); startProgressLoop(); updateMediaSession();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  } else if (e.data === S.PAUSED) {
    isPlaying = false; setPlayIcons(false); stopProgressLoop();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  } else if (e.data === S.ENDED) {
    stopProgressLoop();
    if (isAd) return;
    if (isLoop) { player.seekTo(0); player.playVideo(); } else playNext();
  }
}

function onPlayerError() {
  setTimeout(playNext, 800);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden && isPlaying && player?.getPlayerState) {
    setTimeout(() => {
      if (player.getPlayerState() !== YT.PlayerState.PLAYING) player.playVideo();
    }, 300);
  }
});

function startProgressLoop() {
  stopProgressLoop();
  progressTimer = setInterval(() => {
    if (!player?.getCurrentTime || currentIndex < 0) return;
    const track = queue[currentIndex];
    const playingId = player.getVideoData?.().video_id;
    const cur = player.getCurrentTime(), dur = player.getDuration();

    // Rilevamento pubblicità (ID diverso dal brano richiesto oppure durata < 35s su brano > 60s)
    const idMismatch = !!(playingId && track && playingId !== track.id);
    const shortAd = !!(dur > 0 && dur < 35 && (!track.durationSec || track.durationSec > 60));
    const adNow = idMismatch || shortAd;

    if (adNow !== isAd) {
      isAd = adNow;
      document.body.classList.toggle("ad", isAd);
      if (isAd) {
        if (player.mute) player.mute();
        if (player.setPlaybackRate) player.setPlaybackRate(2);
        setNowPlayingText("🔇 Pubblicità (mutata 2x)…", track.title);
      } else {
        if (player.unMute) player.unMute();
        if (player.setPlaybackRate) player.setPlaybackRate(1);
        setNowPlayingText(track.title, track.channel);
        updateMediaSession();
      }
    }
    if (isAd || isSeeking || !(dur > 0)) return;

    const bar = $("seek-bar");
    bar.max = Math.floor(dur);
    bar.value = Math.floor(cur);
    bar.style.setProperty("--p", (cur / dur) * 100 + "%");
    $("mini-progress-fill").style.width = (cur / dur) * 100 + "%";
    $("time-current").textContent = formatTime(cur);
    $("time-total").textContent = formatTime(dur);
    updatePositionState(dur, cur);
  }, 250);
}
function stopProgressLoop() { clearInterval(progressTimer); }

function setNowPlayingText(title, channel) {
  $("now-title").textContent = title; $("now-channel").textContent = channel;
  $("fp-title").textContent = title; $("fp-channel").textContent = channel;
}

/* ---------- Dati e ricerca ---------- */
async function fetchVideoMetadata(videoId) {
  const base = { id: videoId, durationSec: 0, durationText: "", thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` };
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
    if (!res.ok) throw new Error();
    const d = await res.json();
    return { ...base, title: d.title, channel: d.author_name };
  } catch {
    return { ...base, title: `Brano YouTube (${videoId})`, channel: "YouTube" };
  }
}

async function searchMusicTracks(q, maxResults = 25) {
  if (!apiKey) return [];
  const s = await (await fetch(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=10&regionCode=IT&maxResults=${maxResults}&q=${encodeURIComponent(q)}&key=${apiKey}`)).json();
  if (s.error) throw new Error(s.error.message);
  const ids = (s.items || []).map((i) => i.id.videoId).filter(Boolean).join(",");
  if (!ids) return [];
  const d = await (await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${ids}&key=${apiKey}`)).json();
  return (d.items || [])
    .map((i) => {
      const sec = parseISODuration(i.contentDetails.duration);
      return {
        id: i.id,
        title: decodeHTML(i.snippet.title),
        channel: decodeHTML(i.snippet.channelTitle).replace(/ - Topic$/i, ""),
        durationSec: sec, durationText: formatTime(sec),
        thumb: i.snippet.thumbnails.medium.url
      };
    })
    .filter((t) => t.durationSec >= 75 && t.durationSec <= 390 && isLikelySong(t.title));
}

async function handleSearch() {
  const query = $("search-input").value.trim();
  if (!query) return;
  const directId = extractVideoId(query);
  if (directId) {
    const track = await fetchVideoMetadata(directId);
    renderList($("results-list"), [track], "add");
    playTrackList([track], 0);
    return;
  }
  if (!apiKey) {
    alert("Per cercare per nome serve una YouTube API Key (⚙️). Oppure incolla un link YouTube.");
    $("settings-modal").classList.remove("hidden");
    return;
  }
  try {
    const tracks = await searchMusicTracks(query);
    if (!tracks.length) return alert("Nessun brano trovato per questa ricerca.");
    renderList($("results-list"), tracks, "add");
  } catch (err) {
    alert("Errore API YouTube: " + err.message);
  }
}

/* ---------- Liste ---------- */
function renderList(container, tracks, mode) {
  container.replaceChildren();
  tracks.forEach((track, idx) => {
    const row = document.createElement("div");
    row.className = "track-item";
    row.dataset.id = track.id;
    if (queue[currentIndex]?.id === track.id) row.classList.add("current");

    const img = new Image(); img.src = track.thumb; img.alt = ""; img.loading = "lazy";
    const meta = document.createElement("div"); meta.className = "track-meta";
    const t = document.createElement("div"); t.className = "title"; t.textContent = track.title;
    const c = document.createElement("div"); c.className = "channel";
    c.textContent = track.durationText ? `${track.channel} • ${track.durationText}` : track.channel;
    meta.append(t, c);

    const btn = document.createElement("button");
    btn.className = "add-btn";
    btn.textContent = mode === "add" ? (playlist.some((p) => p.id === track.id) ? "✓" : "+ Playlist") : "✕";
    btn.onclick = (e) => {
      e.stopPropagation();
      if (mode === "add") { addToPlaylist(track); btn.textContent = "✓"; }
      else { playlist.splice(idx, 1); savePlaylist(); }
    };

    row.onclick = () => playTrackList(tracks, idx);
    row.append(img, meta, btn);
    container.appendChild(row);
  });
}

function savePlaylist() { store.set("my_playlist", playlist); renderPlaylist(); }
function addToPlaylist(track) { if (!playlist.some((t) => t.id === track.id)) { playlist.push(track); savePlaylist(); } }
function renderPlaylist() {
  $("pl-count").textContent = playlist.length;
  renderList($("playlist-list"), playlist, "remove");
}
function highlightCurrent() {
  const id = queue[currentIndex]?.id;
  document.querySelectorAll(".track-item").forEach((r) => r.classList.toggle("current", r.dataset.id === id));
}

/* ---------- Riproduzione ---------- */
function playTrackList(list, index) {
  queue = [...list]; currentIndex = index;
  const track = queue[currentIndex];
  if (!track || !player) return;

  isAd = false;
  document.body.classList.remove("ad");
  if (player.unMute) player.unMute();
  if (player.setPlaybackRate) player.setPlaybackRate(1);

  playedIds.add(track.id);
  setNowPlayingText(track.title, track.channel);
  ["now-thumb", "fp-art"].forEach((id) => { $(id).src = track.thumb; });
  $("now-thumb").classList.remove("hidden");
  $("fp-bg").style.backgroundImage = `url("${track.thumb}")`;
  $("seek-bar").value = 0; $("seek-bar").style.setProperty("--p", "0%");
  $("mini-progress-fill").style.width = "0";
  $("time-current").textContent = "0:00"; $("time-total").textContent = "0:00";

  player.loadVideoById(track.id);
  updateMediaSession();
  highlightCurrent();
}

async function enqueueSimilarSongs(current) {
  if (!apiKey || !current) return false;
  try {
    const artist = extractArtistName(current);
    if (artist.length < 2) return false;
    const related = (await searchMusicTracks(`${artist} -`, 20)).filter((t) => !playedIds.has(t.id));
    const a = artist.toLowerCase();
    const matched = related.filter((t) => t.title.toLowerCase().includes(a) || t.channel.toLowerCase().includes(a));
    const pool = matched.length ? matched : related;
    if (pool.length) { queue.push(...pool); return true; }
  } catch (e) { console.error("Errore radio automatica:", e); }
  return false;
}

async function playNext() {
  if (!queue.length) return;
  if (isShuffle && queue.length > 1) {
    let n; do { n = Math.floor(Math.random() * queue.length); } while (n === currentIndex);
    return playTrackList(queue, n);
  }
  if (currentIndex + 1 < queue.length) return playTrackList(queue, currentIndex + 1);
  const added = await enqueueSimilarSongs(queue[currentIndex]);
  playTrackList(queue, added ? currentIndex + 1 : 0);
}

function playPrev() {
  if (!queue.length) return;
  if (player?.getCurrentTime?.() > 3) return player.seekTo(0);
  playTrackList(queue, (currentIndex - 1 + queue.length) % queue.length);
}

function togglePlay() {
  if (!player?.playVideo) return;
  isPlaying ? player.pauseVideo() : player.playVideo();
}

/* ---------- Schermata di blocco / notifiche (Media Session) ---------- */
function updatePositionState(dur, cur) {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState || !(dur > 0)) return;
  try { navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(cur, dur), playbackRate: 1 }); } catch {}
}
function updateMediaSession() {
  if (!("mediaSession" in navigator) || currentIndex < 0) return;
  const track = queue[currentIndex];
  const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({
    title: track.title, artist: track.channel,
    artwork: [{ src: track.thumb, sizes: "480x360", type: "image/jpeg" }]
  });
  const set = (a, fn) => { try { ms.setActionHandler(a, fn); } catch {} };
  set("play", () => player.playVideo());
  set("pause", () => player.pauseVideo());
  set("previoustrack", playPrev);
  set("nexttrack", playNext);
  set("seekto", (d) => player.seekTo(d.seekTime, true));
  set("seekbackward", (d) => player.seekTo(Math.max(0, player.getCurrentTime() - (d.seekOffset || 10)), true));
  set("seekforward", (d) => player.seekTo(player.getCurrentTime() + (d.seekOffset || 10), true));
}

/* ---------- Condivisione: nel link vanno solo gli ID ---------- */
async function checkSharedPlaylist() {
  const m = location.hash.match(/^#pl=([\w,-]+)$/);
  if (!m) return;
  const ids = m[1].split(",").filter((id) => /^[\w-]{11}$/.test(id));
  history.replaceState(null, "", location.pathname);
  if (!ids.length || !confirm(`Importare una playlist condivisa da ${ids.length} brani?`)) return;
  playlist = await Promise.all(ids.map(fetchVideoMetadata));
  savePlaylist();
}

/* ---------- Player grande ---------- */
const fp = $("full-player");
function openFull() { fp.classList.add("open"); fp.setAttribute("aria-hidden", "false"); }
function closeFull() { fp.classList.remove("open"); fp.setAttribute("aria-hidden", "true"); }
$("open-full").onclick = openFull;
$("close-full").onclick = closeFull;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeFull(); });

let touchY = null;
fp.addEventListener("touchstart", (e) => { touchY = e.target.closest("input") ? null : e.touches[0].clientY; }, { passive: true });
fp.addEventListener("touchend", (e) => {
  if (touchY !== null && e.changedTouches[0].clientY - touchY > 90) closeFull();
  touchY = null;
});

/* ---------- Eventi UI ---------- */
$("search-btn").onclick = handleSearch;
$("search-input").onkeydown = (e) => { if (e.key === "Enter") handleSearch(); };
document.querySelectorAll(".js-play").forEach((b) => (b.onclick = togglePlay));
document.querySelectorAll(".js-next").forEach((b) => (b.onclick = playNext));
$("btn-prev").onclick = playPrev;
$("btn-shuffle").onclick = (e) => { isShuffle = !isShuffle; e.currentTarget.classList.toggle("active-mode", isShuffle); };
$("btn-loop").onclick = (e) => { isLoop = !isLoop; e.currentTarget.classList.toggle("active-mode", isLoop); };

const seekBar = $("seek-bar");
seekBar.oninput = () => {
  isSeeking = true;
  $("time-current").textContent = formatTime(seekBar.value);
  seekBar.style.setProperty("--p", (seekBar.value / seekBar.max) * 100 + "%");
};
seekBar.onchange = () => {
  if (player?.seekTo && !isAd) player.seekTo(Number(seekBar.value), true);
  isSeeking = false;
};

document.querySelectorAll(".tab").forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    $("results-list").classList.toggle("hidden", tab.dataset.tab !== "results");
    $("playlist-view").classList.toggle("hidden", tab.dataset.tab !== "playlist");
  };
});

$("btn-play-all").onclick = () => {
  if (!playlist.length) return alert("La playlist è vuota.");
  playTrackList(playlist, isShuffle ? Math.floor(Math.random() * playlist.length) : 0);
};
$("btn-share-pl").onclick = async () => {
  if (!playlist.length) return alert("La playlist è vuota.");
  const url = `${location.origin}${location.pathname}#pl=${playlist.map((t) => t.id).join(",")}`;
  try { await navigator.clipboard.writeText(url); alert("Link copiato negli appunti!"); }
  catch { prompt("Copia il link:", url); }
};
$("btn-clear-pl").onclick = () => { if (confirm("Vuoi svuotare la playlist?")) { playlist = []; savePlaylist(); } };

$("btn-settings").onclick = () => { $("api-key-input").value = apiKey; $("settings-modal").classList.remove("hidden"); };
$("btn-close-settings").onclick = () => $("settings-modal").classList.add("hidden");
$("btn-save-key").onclick = () => {
  apiKey = $("api-key-input").value.trim();
  store.set("yt_api_key", apiKey);
  $("settings-modal").classList.add("hidden");
};

setPlayIcons(false);
renderPlaylist();
checkSharedPlaylist();