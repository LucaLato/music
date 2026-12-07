let player = null;
let isPlaying = false;
let isShuffle = false;
let isLoop = false;
let isSeeking = false;
let isAdPlaying = false;
let progressTimer = null;

let queue = [];
let playedIds = new Set();
let currentIndex = -1;
let playlist = JSON.parse(localStorage.getItem("my_playlist") || "[]");
let apiKey = localStorage.getItem("yt_api_key") || "";

function onYouTubeIframeAPIReady() {
  player = new YT.Player("yt-player", {
    height: "200",
    width: "200",
    playerVars: {
      playsinline: 1,
      controls: 0,
      rel: 0,
      modestbranding: 1,
      origin: window.location.origin
    },
    events: {
      onStateChange: onPlayerStateChange
    }
  });
}

function onPlayerStateChange(event) {
  if (event.data === YT.PlayerState.PLAYING) {
    isPlaying = true;
    document.getElementById("btn-play").textContent = "⏸";
    startProgressLoop();
    updateMediaSession();
  } else if (event.data === YT.PlayerState.PAUSED) {
    isPlaying = false;
    document.getElementById("btn-play").textContent = "▶";
    stopProgressLoop();
  } else if (event.data === YT.PlayerState.ENDED) {
    stopProgressLoop();
    if (isAdPlaying) return;
    if (isLoop) {
      player.seekTo(0);
      player.playVideo();
    } else {
      playNext();
    }
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden && isPlaying && player && player.playVideo) {
    setTimeout(() => {
      if (player.getPlayerState() !== YT.PlayerState.PLAYING) {
        player.playVideo();
      }
    }, 300);
  }
});

function formatTime(sec) {
  if (!sec || isNaN(sec)) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

function parseISODuration(iso) {
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const h = parseInt(match[1] || 0, 10);
  const m = parseInt(match[2] || 0, 10);
  const s = parseInt(match[3] || 0, 10);
  return h * 3600 + m * 60 + s;
}

function startProgressLoop() {
  stopProgressLoop();
  progressTimer = setInterval(() => {
    if (!player || !player.getCurrentTime || currentIndex < 0) return;

    const targetTrack = queue[currentIndex];
    const videoData = player.getVideoData ? player.getVideoData() : null;
    const playingId = videoData && videoData.video_id ? videoData.video_id : "";
    const cur = player.getCurrentTime();
    const dur = player.getDuration();

    const idMismatch = playingId && targetTrack && playingId !== targetTrack.id;
    const shortAd = dur > 0 && dur < 35 && (!targetTrack.durationSec || targetTrack.durationSec > 60);

    if (idMismatch || shortAd) {
      if (!isAdPlaying) {
        isAdPlaying = true;
        if (player.mute) player.mute();
        if (player.setPlaybackRate) player.setPlaybackRate(2);
        document.getElementById("now-title").textContent = "🔇 Pubblicità (mutata 2x)...";
        document.getElementById("now-channel").textContent = targetTrack.title;
      }
      return;
    } else if (isAdPlaying) {
      isAdPlaying = false;
      if (player.unMute) player.unMute();
      if (player.setPlaybackRate) player.setPlaybackRate(1);
      document.getElementById("now-title").textContent = targetTrack.title;
      document.getElementById("now-channel").textContent = targetTrack.channel;
      updateMediaSession();
    }

    if (!isSeeking && dur > 0) {
      const seekBar = document.getElementById("seek-bar");
      seekBar.max = Math.floor(dur);
      seekBar.value = Math.floor(cur);
      document.getElementById("time-current").textContent = formatTime(cur);
      document.getElementById("time-total").textContent = formatTime(dur);
    }
  }, 250);
}

function stopProgressLoop() {
  if (progressTimer) clearInterval(progressTimer);
}

function extractVideoId(input) {
  const reg = /(?:youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;
  const match = input.match(reg);
  return match ? match[1] : null;
}

// Scarta video lunghi, podcast, compilation e titoli in alfabeti non latini (hindi, arabo, cirillico, ecc.)
function isLikelySong(title) {
  const blocked = /(full album|album completo|podcast|intervista|interview|1 hour|2 hours|compilation|live concert|concerto|reaction|analisi|spiegazione|trailer|teaser|slowed|reverb|sped up|8d audio|karaoke|instrumental|type beat)/i;
  const nonLatinScript = /[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0B80-\u0BFF\u0C00-\u0C7F\u4E00-\u9FFF]/;
  return !blocked.test(title) && !nonLatinScript.test(title);
}

// Estrae il nome vero dell'artista dal titolo (es. "Kid Yugi - Lilith" -> "Kid Yugi") o dal canale
function extractArtistName(track) {
  const title = track.title || "";
  if (title.includes(" - ")) {
    const beforeDash = title.split(" - ")[0];
    // Rimuove eventuali featuring per isolare l'artista principale
    return beforeDash.split(/ft\.|feat\.|,|&| x /i)[0].trim();
  }
  return (track.channel || "")
    .replace(/ - Topic$/i, "")
    .replace(/VEVO|Official|Channel|Music|Records|Entertainment/gi, "")
    .trim();
}

async function fetchVideoMetadata(videoId) {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const res = await fetch(oembedUrl);
    if (!res.ok) throw new Error();
    const data = await res.json();
    return {
      id: videoId,
      title: data.title,
      channel: data.author_name,
      durationSec: 0,
      durationText: "",
      thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    };
  } catch {
    return {
      id: videoId,
      title: `Brano YouTube (${videoId})`,
      channel: "YouTube",
      durationSec: 0,
      durationText: "",
      thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    };
  }
}

async function searchMusicTracks(queryText, maxResults = 25) {
  if (!apiKey) return [];
  const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=10&regionCode=IT&maxResults=${maxResults}&q=${encodeURIComponent(queryText)}&key=${apiKey}`;
  const searchRes = await fetch(searchUrl);
  const searchData = await searchRes.json();
  if (searchData.error) throw new Error(searchData.error.message);

  const ids = searchData.items.map(item => item.id.videoId).filter(Boolean).join(",");
  if (!ids) return [];

  const detailsUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${ids}&key=${apiKey}`;
  const detailsRes = await fetch(detailsUrl);
  const detailsData = await detailsRes.json();

  return detailsData.items
    .map(item => {
      const sec = parseISODuration(item.contentDetails.duration);
      return {
        id: item.id,
        title: item.snippet.title,
        channel: item.snippet.channelTitle.replace(/ - Topic$/i, ""),
        durationSec: sec,
        durationText: formatTime(sec),
        thumb: item.snippet.thumbnails.medium.url
      };
    })
    .filter(track => track.durationSec >= 75 && track.durationSec <= 390 && isLikelySong(track.title));
}

async function handleSearch() {
  const query = document.getElementById("search-input").value.trim();
  if (!query) return;

  const directId = extractVideoId(query);
  if (directId) {
    const track = await fetchVideoMetadata(directId);
    renderResults([track]);
    playTrackList([track], 0);
    return;
  }

  if (!apiKey) {
    alert("Inserisci la tua YouTube API Key nelle impostazioni (⚙️) per cercare per nome, oppure incolla direttamente un link YouTube.");
    document.getElementById("settings-modal").classList.remove("hidden");
    return;
  }

  try {
    const tracks = await searchMusicTracks(query, 25);
    if (tracks.length === 0) {
      alert("Nessun brano musicale trovato per questa ricerca.");
      return;
    }
    renderResults(tracks);
  } catch (err) {
    alert("Errore API YouTube: " + err.message);
  }
}

function renderResults(tracks) {
  const container = document.getElementById("results-list");
  container.innerHTML = "";
  tracks.forEach((track, idx) => {
    const el = document.createElement("div");
    el.className = "track-item";
    const metaSub = track.durationText ? `${track.channel} • ${track.durationText}` : track.channel;
    el.innerHTML = `
      <img src="${track.thumb}" alt="" />
      <div class="track-meta">
        <div class="title">${track.title}</div>
        <div class="channel">${metaSub}</div>
      </div>
      <button class="add-btn">+ Playlist</button>
    `;
    el.querySelector(".track-meta").onclick = () => playTrackList(tracks, idx);
    el.querySelector("img").onclick = () => playTrackList(tracks, idx);
    el.querySelector(".add-btn").onclick = (e) => {
      e.stopPropagation();
      addToPlaylist(track);
      e.target.textContent = "✓";
    };
    container.appendChild(el);
  });
}

function playTrackList(list, index) {
  queue = [...list];
  currentIndex = index;
  const track = queue[currentIndex];
  if (!track || !player) return;

  isAdPlaying = false;
  if (player.unMute) player.unMute();
  if (player.setPlaybackRate) player.setPlaybackRate(1);

  playedIds.add(track.id);

  document.getElementById("now-title").textContent = track.title;
  document.getElementById("now-channel").textContent = track.channel;
  const thumbEl = document.getElementById("now-thumb");
  thumbEl.src = track.thumb;
  thumbEl.classList.remove("hidden");

  document.getElementById("seek-bar").value = 0;
  document.getElementById("time-current").textContent = "0:00";
  document.getElementById("time-total").textContent = "0:00";

  player.loadVideoById(track.id);
  updateMediaSession();
}

// Radio intelligente: cerca altri brani dello stesso artista o featuring correlati
async function enqueueSimilarSongs(currentTrack) {
  if (!apiKey || !currentTrack) return false;
  try {
    const artist = extractArtistName(currentTrack);
    if (!artist || artist.length < 2) return false;

    const related = await searchMusicTracks(`${artist} -`, 20);
    // Dà priorità ai brani che contengono davvero il nome dell'artista nel titolo o nel canale
    const artistLower = artist.toLowerCase();
    const matched = related.filter(t =>
      !playedIds.has(t.id) &&
      (t.title.toLowerCase().includes(artistLower) || t.channel.toLowerCase().includes(artistLower))
    );

    const pool = matched.length > 0 ? matched : related.filter(t => !playedIds.has(t.id));
    if (pool.length > 0) {
      queue.push(...pool);
      return true;
    }
  } catch (e) {
    console.error("Errore radio automatica:", e);
  }
  return false;
}

async function playNext() {
  if (queue.length === 0) return;

  if (isShuffle && queue.length > 1) {
    let next;
    do {
      next = Math.floor(Math.random() * queue.length);
    } while (next === currentIndex);
    playTrackList(queue, next);
    return;
  }

  if (currentIndex + 1 < queue.length) {
    playTrackList(queue, currentIndex + 1);
  } else {
    const currentTrack = queue[currentIndex];
    const added = await enqueueSimilarSongs(currentTrack);
    if (added) {
      playTrackList(queue, currentIndex + 1);
    } else {
      playTrackList(queue, 0);
    }
  }
}

function playPrev() {
  if (queue.length === 0) return;
  if (player && player.getCurrentTime && player.getCurrentTime() > 3) {
    player.seekTo(0);
    return;
  }
  const prev = (currentIndex - 1 + queue.length) % queue.length;
  playTrackList(queue, prev);
}

function updateMediaSession() {
  if (!("mediaSession" in navigator) || currentIndex < 0) return;
  const track = queue[currentIndex];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title,
    artist: track.channel,
    artwork: [{ src: track.thumb, sizes: "480x360", type: "image/jpeg" }]
  });
  navigator.mediaSession.setActionHandler("play", () => player.playVideo());
  navigator.mediaSession.setActionHandler("pause", () => player.pauseVideo());
  navigator.mediaSession.setActionHandler("previoustrack", playPrev);
  navigator.mediaSession.setActionHandler("nexttrack", playNext);
}

function savePlaylist() {
  localStorage.setItem("my_playlist", JSON.stringify(playlist));
  renderPlaylist();
}

function addToPlaylist(track) {
  if (playlist.some(t => t.id === track.id)) return;
  playlist.push(track);
  savePlaylist();
}

function renderPlaylist() {
  document.getElementById("pl-count").textContent = playlist.length;
  const container = document.getElementById("playlist-list");
  container.innerHTML = "";
  playlist.forEach((track, idx) => {
    const el = document.createElement("div");
    el.className = "track-item";
    el.innerHTML = `
      <img src="${track.thumb}" alt="" />
      <div class="track-meta">
        <div class="title">${track.title}</div>
        <div class="channel">${track.channel}</div>
      </div>
      <button class="add-btn">✕</button>
    `;
    el.querySelector(".track-meta").onclick = () => playTrackList(playlist, idx);
    el.querySelector("img").onclick = () => playTrackList(playlist, idx);
    el.querySelector(".add-btn").onclick = (e) => {
      e.stopPropagation();
      playlist.splice(idx, 1);
      savePlaylist();
    };
    container.appendChild(el);
  });
}

function checkSharedPlaylist() {
  const hash = window.location.hash;
  if (hash.startsWith("#pl=")) {
    try {
      const decoded = JSON.parse(decodeURIComponent(atob(hash.slice(4))));
      if (Array.isArray(decoded) && confirm(`Vuoi importare una playlist condivisa da ${decoded.length} brani?`)) {
        playlist = decoded;
        savePlaylist();
        history.replaceState(null, "", window.location.pathname);
      }
    } catch (e) {
      console.error("Link playlist non valido");
    }
  }
}

document.getElementById("search-btn").onclick = handleSearch;
document.getElementById("search-input").onkeydown = (e) => { if (e.key === "Enter") handleSearch(); };
document.getElementById("btn-play").onclick = () => {
  if (!player) return;
  isPlaying ? player.pauseVideo() : player.playVideo();
};
document.getElementById("btn-next").onclick = playNext;
document.getElementById("btn-prev").onclick = playPrev;

document.getElementById("btn-shuffle").onclick = (e) => {
  isShuffle = !isShuffle;
  e.target.classList.toggle("active-mode", isShuffle);
};

document.getElementById("btn-loop").onclick = (e) => {
  isLoop = !isLoop;
  e.target.classList.toggle("active-mode", isLoop);
};

const seekBar = document.getElementById("seek-bar");
seekBar.oninput = () => {
  isSeeking = true;
  document.getElementById("time-current").textContent = formatTime(seekBar.value);
};
seekBar.onchange = () => {
  if (player && player.seekTo && !isAdPlaying) {
    player.seekTo(Number(seekBar.value), true);
  }
  isSeeking = false;
};

document.querySelectorAll(".tab").forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    tab.classList.add("active");
    const target = tab.dataset.tab;
    document.getElementById("results-list").classList.toggle("hidden", target !== "results");
    document.getElementById("playlist-view").classList.toggle("hidden", target !== "playlist");
  };
});

document.getElementById("btn-play-all").onclick = () => {
  if (playlist.length === 0) return alert("La playlist è vuota.");
  const startIdx = isShuffle ? Math.floor(Math.random() * playlist.length) : 0;
  playTrackList(playlist, startIdx);
};

document.getElementById("btn-share-pl").onclick = () => {
  if (playlist.length === 0) return alert("La playlist è vuota.");
  const encoded = btoa(encodeURIComponent(JSON.stringify(playlist)));
  const shareUrl = `${window.location.origin}${window.location.pathname}#pl=${encoded}`;
  navigator.clipboard.writeText(shareUrl);
  alert("Link della playlist copiato negli appunti! Invialo ai tuoi amici.");
};

document.getElementById("btn-clear-pl").onclick = () => {
  if (confirm("Vuoi svuotare la playlist?")) {
    playlist = [];
    savePlaylist();
  }
};

document.getElementById("btn-settings").onclick = () => {
  document.getElementById("api-key-input").value = apiKey;
  document.getElementById("settings-modal").classList.remove("hidden");
};
document.getElementById("btn-close-settings").onclick = () => {
  document.getElementById("settings-modal").classList.add("hidden");
};
document.getElementById("btn-save-key").onclick = () => {
  apiKey = document.getElementById("api-key-input").value.trim();
  localStorage.setItem("yt_api_key", apiKey);
  document.getElementById("settings-modal").classList.add("hidden");
};

checkSharedPlaylist();
renderPlaylist();