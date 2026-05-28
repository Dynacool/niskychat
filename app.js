// ═══════════════════════════════════════════════════════════
//  app.js — niskychat
//  Features: Email/Password auth · Creator role · Room permissions
//            Registration control · Room-create control · Notifications
//            Image sending (compressed) · Camera capture · Profile pictures
//            Typing indicators · Online presence · Replies · @Pings
//            Site name editing (admin) · Persistent notifications
// ═══════════════════════════════════════════════════════════

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  signOut, onAuthStateChanged, sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  getFirestore, collection, doc, addDoc, getDoc, setDoc, updateDoc, deleteDoc,
  onSnapshot, query, orderBy, limit, serverTimestamp, getDocs, where
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
  getStorage, ref as sRef, uploadBytesResumable, getDownloadURL
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js";
import { FIREBASE_CONFIG, DEFAULT_ROOMS, ADMIN_USERNAME } from "./firebase-config.js";

// ── Firebase init ──────────────────────────────────────────
const app     = initializeApp(FIREBASE_CONFIG);
const auth    = getAuth(app);
const db      = getFirestore(app);
const storage = getStorage(app);

// ── State ──────────────────────────────────────────────────
let me            = null;
let serverSettings = {};
let activeConvo   = null;
let allUsers      = {};
let notifications = [];
let groupConvos   = [];
let dmSearchQuery = '';          // current DM search string
let dmUnread      = {};          // dmId → true if unread
let dmLastMsgTime = {};          // dmId → timestamp ms of last msg
let dmUnsubMap    = {};          // dmId → unsubscribe fn for last-msg listener

let unsubMsgs    = null;
let unsubUsers   = null;
let unsubTyping  = null;
let unsubSettings= null;
let unsubConvos  = null;
let typingTimer  = null;
let presenceInt  = null;
let pendingFile  = null;
let replyingTo   = null;      // { id, username, text }
let mentionDropOpen = false;   // @ mention dropdown active
let mentionQuery    = '';      // current search string after @
let mentionIndex    = 0;       // selected index in dropdown
let lastMsgIds   = new Set(); // track seen message IDs for notifications
let unsubRead    = null;       // read receipt listener
let readReceipts = {};         // uid → { username, avatar, color, readAt }
let notifSound   = null;

const COLORS   = ['#7c6af5','#f472b6','#fb923c','#34d399','#38bdf8','#a78bfa','#f87171','#fbbf24'];
const MSG_LIMIT = 80;
const MAX_MB    = 10;
const THUMB_SIZE = 96;  // profile picture thumbnail px
const IMG_MAX_PX = 1200; // max image dimension before compression
const IMG_QUALITY = 0.82;
const THEME_KEY = 'niskychat_theme';
const HIDDEN_DMS_KEY = 'niskychat_hidden_dms';
const HIDDEN_DMS_COLLAPSED_KEY = 'niskychat_hidden_dms_collapsed';
const NOTIF_STORAGE_KEY = 'niskychat_notifs';

const $ = id => document.getElementById(id);

// ── Notification persistence ───────────────────────────────
function loadPersistedNotifs() {
  try { return JSON.parse(localStorage.getItem(NOTIF_STORAGE_KEY) || '[]'); }
  catch { return []; }
}
function savePersistedNotifs() {
  try { localStorage.setItem(NOTIF_STORAGE_KEY, JSON.stringify(notifications.slice(0,50))); }
  catch {}
}

function getHiddenDms() {
  try { return JSON.parse(localStorage.getItem(HIDDEN_DMS_KEY) || '[]'); }
  catch { return []; }
}
function setHiddenDms(ids) {
  localStorage.setItem(HIDDEN_DMS_KEY, JSON.stringify([...new Set(ids)]));
}
function isHiddenDmsCollapsed() {
  return localStorage.getItem(HIDDEN_DMS_COLLAPSED_KEY) === 'true';
}

// ── Theme ──────────────────────────────────────────────────
function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.body.dataset.theme = next;
  localStorage.setItem(THEME_KEY, next);
  const isLight = next === 'light';
  ['theme-toggle-btn', 'auth-theme-toggle-btn'].forEach(id => {
    const btn = $(id); if (!btn) return;
    btn.title = isLight ? 'Switch to dark mode' : 'Switch to light mode';
    btn.setAttribute('aria-label', btn.title);
    btn.querySelector('.theme-icon-sun').style.display  = isLight ? 'none' : '';
    btn.querySelector('.theme-icon-moon').style.display = isLight ? '' : 'none';
  });
}

applyTheme(localStorage.getItem(THEME_KEY) || 'light');
['theme-toggle-btn', 'auth-theme-toggle-btn'].forEach(id => {
  $(id).addEventListener('click', e => {
    e.stopPropagation();
    applyTheme(document.body.dataset.theme === 'light' ? 'dark' : 'light');
  });
});

// ── Notif sound (tiny beep via Web Audio) ─────────────────
function playNotifBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.frequency.value = 880;
    osc.type = 'sine';
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
    osc.start(); osc.stop(ctx.currentTime + 0.2);
  } catch(_) {}
}

// ═══════════════════════════════════════════════════════════
//  AUTH UI
// ═══════════════════════════════════════════════════════════

document.querySelectorAll('.auth-tab').forEach(btn =>
  btn.addEventListener('click', () => switchAuthTab(btn.dataset.tab)));
document.querySelectorAll('[data-switch]').forEach(a =>
  a.addEventListener('click', e => { e.preventDefault(); switchAuthTab(a.dataset.switch); }));

function switchAuthTab(tab) {
  $('form-login').style.display    = tab === 'login'    ? '' : 'none';
  $('form-register').style.display = tab === 'register' ? '' : 'none';
  document.querySelectorAll('.auth-tab').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));
  $('login-error').textContent = '';
  $('register-error').textContent = '';
}

document.querySelectorAll('.pw-eye').forEach(btn => {
  btn.addEventListener('click', () => {
    const inp  = $(btn.dataset.target);
    const show = inp.type === 'password';
    inp.type   = show ? 'text' : 'password';
    btn.querySelector('.icon-eye').style.display     = show ? 'none' : '';
    btn.querySelector('.icon-eye-off').style.display = show ? '' : 'none';
  });
});

$('reg-password').addEventListener('input', function () {
  const v = this.value, fill = $('pw-meter-fill'), lbl = $('pw-meter-label');
  if (!v) { fill.style.width = '0'; lbl.textContent = ''; return; }
  let s = 0;
  if (v.length >= 8) s++; if (/[A-Z]/.test(v)) s++;
  if (/[0-9]/.test(v)) s++; if (/[^A-Za-z0-9]/.test(v)) s++;
  const lvl = ['','Weak','Fair','Good','Strong'];
  const col = ['','#f87171','#fbbf24','#34d399','#7c6af5'];
  fill.style.width = (s * 25) + '%'; fill.style.background = col[s];
  lbl.textContent = lvl[s]; lbl.style.color = col[s];
});

function showAuthErr(form, msg) {
  const el = $(`${form}-error`);
  el.style.display = msg ? 'block' : 'none';
  el.textContent = msg;
  clearTimeout(el._t);
  if (msg) el._t = setTimeout(() => { el.style.display='none'; el.textContent=''; }, 8000);
}

function authErrMsg(err) {
  switch (err.code) {
    case 'auth/invalid-email':              return 'Invalid email address.';
    case 'auth/user-not-found':
    case 'auth/wrong-password':
    case 'auth/invalid-credential':         return 'Incorrect email or password.';
    case 'auth/email-already-in-use':       return 'Email already in use.';
    case 'auth/weak-password':              return 'Password must be at least 6 characters.';
    case 'auth/too-many-requests':          return 'Too many attempts. Try again later.';
    case 'auth/network-request-failed':     return 'Network error. Check your connection.';
    case 'auth/configuration-not-found':
    case 'auth/admin-restricted-operation': return 'Email/Password auth not enabled in Firebase Console.';
    default: return err.message || 'Something went wrong.';
  }
}

function validateConfig() {
  const c = FIREBASE_CONFIG;
  if (!c || c.apiKey === 'YOUR_API_KEY' || !c.projectId)
    return 'Fill in firebase-config.js with your Firebase project details.';
  return null;
}

// ── Register ───────────────────────────────────────────────
$('register-btn').addEventListener('click', handleRegister);
['reg-username','reg-email','reg-password'].forEach(id =>
  $(id).addEventListener('keydown', e => { if (e.key === 'Enter') handleRegister(); }));

async function handleRegister() {
  const cfgErr = validateConfig();
  if (cfgErr) { showAuthErr('register', cfgErr); return; }

  const username = $('reg-username').value.trim();
  const email    = $('reg-email').value.trim();
  const password = $('reg-password').value;

  if (!username)            { showAuthErr('register', 'Please choose a username.'); return; }
  if (username.length < 2)  { showAuthErr('register', 'Username must be at least 2 chars.'); return; }
  if (username.length > 24) { showAuthErr('register', 'Username too long (max 24).'); return; }
  if (!/^[a-zA-Z0-9_\-. ]+$/.test(username)) { showAuthErr('register', 'Username: letters, numbers, _ - . only.'); return; }
  if (!email)    { showAuthErr('register', 'Please enter your email.'); return; }
  if (!password) { showAuthErr('register', 'Please choose a password.'); return; }

  const btn = $('register-btn');
  btn.disabled = true; btn.textContent = 'Creating account…';

  try {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const uid  = cred.user.uid;

    try {
      const settSnap = await getDoc(doc(db, 'settings', 'server'));
      if (settSnap.exists() && settSnap.data().openRegistration === false) {
        await cred.user.delete(); await signOut(auth);
        showAuthErr('register', 'Registration is currently closed. Contact the creator.');
        btn.disabled = false; btn.textContent = 'Create account'; return;
      }
    } catch (_) {}

    const taken = await getDocs(query(collection(db, 'users'), where('username', '==', username)));
    if (!taken.empty) {
      await cred.user.delete(); await signOut(auth);
      showAuthErr('register', 'Username already taken — try another.');
      btn.disabled = false; btn.textContent = 'Create account'; return;
    }

    const color = COLORS[Math.floor(Math.random() * COLORS.length)];
    const role  = (username === ADMIN_USERNAME) ? 'admin' : 'member';

    await setDoc(doc(db, 'users', uid), {
      uid, username, email, color, role,
      online: true, lastSeen: serverTimestamp(), joinedAt: serverTimestamp(),
      banned: false, avatar: null,
    });
  } catch (err) {
    console.error(err);
    showAuthErr('register', authErrMsg(err));
    btn.disabled = false; btn.textContent = 'Create account';
  }
}

// ── Login ──────────────────────────────────────────────────
$('login-btn').addEventListener('click', handleLogin);
$('reset-password-btn').addEventListener('click', handlePasswordReset);
['login-email','login-password'].forEach(id =>
  $(id).addEventListener('keydown', e => { if (e.key === 'Enter') handleLogin(); }));

async function handlePasswordReset() {
  const cfgErr = validateConfig();
  if (cfgErr) { showAuthErr('login', cfgErr); return; }
  const email = $('login-email').value.trim();
  if (!email) { showAuthErr('login', 'Enter your email first, then reset your password.'); return; }
  const btn = $('reset-password-btn');
  btn.disabled = true; btn.textContent = 'Sending reset email...';
  try {
    await sendPasswordResetEmail(auth, email);
    showAuthErr('login', 'Password reset email sent. Check your inbox and spam folder.');
  } catch (err) {
    showAuthErr('login', authErrMsg(err));
  } finally {
    btn.disabled = false; btn.textContent = 'Reset password';
  }
}

async function handleLogin() {
  const cfgErr = validateConfig();
  if (cfgErr) { showAuthErr('login', cfgErr); return; }
  const email    = $('login-email').value.trim();
  const password = $('login-password').value;
  if (!email)    { showAuthErr('login', 'Please enter your email.'); return; }
  if (!password) { showAuthErr('login', 'Please enter your password.'); return; }
  const btn = $('login-btn');
  btn.disabled = true; btn.textContent = 'Signing in…';
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    showAuthErr('login', authErrMsg(err));
    btn.disabled = false; btn.textContent = 'Sign in';
  }
}

onAuthStateChanged(auth, async user => {
  if (user && !me) {
    try {
      const snap = await getDoc(doc(db, 'users', user.uid));
      if (snap.exists()) {
        const d = snap.data();
        if (d.banned) { await signOut(auth); showAuthErr('login', 'Your account has been banned.'); return; }
        me = { uid: user.uid, username: d.username, color: d.color, email: user.email, role: d.role || 'member', avatar: d.avatar || null };
        await updateDoc(doc(db, 'users', user.uid), { online: true, lastSeen: serverTimestamp() });
        launchApp();
      }
    } catch (err) { console.warn('Session restore failed:', err); }
  }
});

// ═══════════════════════════════════════════════════════════
//  SIGN OUT
// ═══════════════════════════════════════════════════════════

$('signout-btn').addEventListener('click', async () => {
  closeAllPopups();
  await goOffline();
  await signOut(auth);
  me = null; activeConvo = null; replyingTo = null;
  [unsubMsgs, unsubUsers, unsubTyping, unsubSettings, unsubConvos].forEach(u => u?.());
  unsubMsgs = unsubUsers = unsubTyping = unsubSettings = unsubConvos = null;
  clearInterval(presenceInt);
  clearPendingFile();
  cancelReply();
  if (unsubRead) { unsubRead(); unsubRead = null; }
  readReceipts = {};
  notifications = [];
  lastMsgIds = new Set();
  $('app').classList.remove('visible');
  $('auth-screen').style.display = '';
  $('login-email').value = ''; $('login-password').value = '';
  $('login-btn').disabled = false; $('login-btn').textContent = 'Sign in';
  switchAuthTab('login');
});

// ═══════════════════════════════════════════════════════════
//  LAUNCH APP
// ═══════════════════════════════════════════════════════════

async function launchApp() {
  if ($('app').classList.contains('visible')) return;
  $('auth-screen').style.display = 'none';
  $('app').classList.add('visible');

  // Load persisted notifications
  notifications = loadPersistedNotifs();
  renderNotifPanel();
  updateNotifDot();

  // Populate user strip
  renderUserStrip();

  await ensureDefaultRooms();
  listenSettings();
  loadChannels();
  listenConversations();
  listenAllUsers();
  wireDmSearch();
  startPresence();
  requestNotifPermission();
  window.addEventListener('beforeunload', goOffline);
}

function renderUserStrip() {
  $('strip-name').textContent   = me.username;
  $('strip-role').textContent   = roleLabel(me.role);

  // Avatar: use profile pic if available
  const av = $('strip-avatar');
  if (me.avatar) {
    av.innerHTML = `<img src="${me.avatar}" style="width:100%;height:100%;border-radius:50%;object-fit:cover"/>`;
    av.style.background = 'transparent';
    av.style.color = 'transparent';
  } else {
    av.innerHTML = me.username[0].toUpperCase();
    av.style.background = me.color + '33';
    av.style.color      = me.color;
  }

  // Popup menu
  const pav = $('popup-avatar');
  if (me.avatar) {
    pav.innerHTML = `<img src="${me.avatar}" style="width:100%;height:100%;border-radius:50%;object-fit:cover"/>`;
    pav.style.background = 'transparent';
  } else {
    pav.innerHTML = me.username[0].toUpperCase();
    pav.style.background = me.color + '33';
    pav.style.color      = me.color;
  }
  $('popup-name').textContent  = me.username;
  $('popup-email').textContent = me.email || '';

  // Show admin/mod button
  $('admin-btn').style.display = (me.role === 'admin' || me.role === 'mod') ? 'flex' : 'none';
}

function roleLabel(role) {
  if (role === 'admin') return '👑 Creator';
  if (role === 'mod')   return '⚡ Moderator';
  return '● Online';
}

async function ensureDefaultRooms() {
  for (const name of DEFAULT_ROOMS) {
    const r = doc(db, 'rooms', name);
    if (!(await getDoc(r)).exists())
      await setDoc(r, { name, createdAt: serverTimestamp(), createdBy: me.uid, chatOpen: true, hidden: false });
  }
}

// ═══════════════════════════════════════════════════════════
//  SERVER SETTINGS (live)
// ═══════════════════════════════════════════════════════════

function listenSettings() {
  if (unsubSettings) unsubSettings();
  unsubSettings = onSnapshot(doc(db, 'settings', 'server'), snap => {
    if (snap.exists()) {
      const prevVersion = serverSettings.updateVersion;
      serverSettings = snap.data();
      // Update displayed site name if set
      const siteName = serverSettings.siteName || 'niskychat';
      document.querySelectorAll('.workspace-name').forEach(el => el.textContent = siteName);
      document.title = siteName;
      // Show update popup if version changed (only after user is logged in)
      if (me && serverSettings.updateVersion !== prevVersion) {
        checkAndShowUpdatePopup(serverSettings);
      }
    } else {
      serverSettings = { openRegistration: true, openRoomCreation: true, announcement: '', siteName: 'niskychat' };
    }
  });
}

// ═══════════════════════════════════════════════════════════
//  USER MENU POPUP
// ═══════════════════════════════════════════════════════════

$('user-menu-trigger').addEventListener('click', e => {
  e.stopPropagation();
  positionPopup($('user-menu'), $('user-strip'), 'above');
  $('user-menu').classList.toggle('open');
  $('notif-panel').classList.remove('open');
});

$('notif-toggle-btn').addEventListener('click', e => {
  e.stopPropagation();
  positionPopup($('notif-panel'), $('notif-toggle-btn'), 'below-right');
  $('notif-panel').classList.toggle('open');
  $('user-menu').classList.remove('open');
  notifications.forEach(n => { n.unread = false; });
  savePersistedNotifs();
  renderNotifPanel();
  updateNotifDot();
  updateTabTitle();
});

document.addEventListener('click', closeAllPopups);

function closeAllPopups() {
  $('user-menu').classList.remove('open');
  $('notif-panel').classList.remove('open');
}

function positionPopup(menu, anchor, pos) {
  const r   = anchor.getBoundingClientRect();
  const pad = 8; // px from screen edge
  // Reset so we can measure natural size
  menu.style.left = menu.style.right = menu.style.top = menu.style.bottom = '';
  menu.style.visibility = 'hidden';
  menu.classList.add('open');
  const mw = menu.offsetWidth  || 300;
  const mh = menu.offsetHeight || 200;
  menu.classList.remove('open');
  menu.style.visibility = '';

  if (pos === 'above') {
    menu.style.top    = '';
    menu.style.bottom = (window.innerHeight - r.top + 8) + 'px';
    // Left-align with anchor but clamp to right edge
    let left = r.left;
    if (left + mw > window.innerWidth - pad) left = window.innerWidth - mw - pad;
    if (left < pad) left = pad;
    menu.style.left  = left + 'px';
    menu.style.right = '';
  } else if (pos === 'below-right') {
    menu.style.bottom = '';
    menu.style.top    = (r.bottom + 8) + 'px';
    // Right-align with anchor but clamp to left edge
    let right = window.innerWidth - r.right;
    // If panel would go off left edge, shift right value so it stays on screen
    const leftEdge = r.right - mw;
    if (leftEdge < pad) right = Math.max(pad, window.innerWidth - mw - pad);
    menu.style.right = right + 'px';
    menu.style.left  = '';
    // Also clamp bottom if panel goes off bottom
    const topVal = r.bottom + 8;
    if (topVal + mh > window.innerHeight - pad) {
      menu.style.top    = '';
      menu.style.bottom = (window.innerHeight - r.top + 8) + 'px';
    }
  }
}

// ── Profile picture from popup menu ───────────────────────
$('change-avatar-btn').addEventListener('click', () => {
  closeAllPopups();
  openAvatarModal();
});

$('change-username-btn').addEventListener('click', () => {
  closeAllPopups();
  openRenameUserModal(me.uid, me.username, true);
});

function openAvatarModal() {
  showModal('Profile Picture', `
    <div style="display:flex;flex-direction:column;align-items:center;gap:16px">
      <div id="avatar-preview" style="width:80px;height:80px;border-radius:50%;background:${me.color}33;color:${me.color};display:flex;align-items:center;justify-content:center;font-size:32px;font-weight:700;overflow:hidden;border:2px solid var(--line2)">
        ${me.avatar ? `<img src="${me.avatar}" style="width:100%;height:100%;object-fit:cover"/>` : me.username[0].toUpperCase()}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
        <label class="btn-ghost" style="cursor:pointer;display:flex;align-items:center;gap:6px;padding:7px 14px">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
          Upload photo
          <input type="file" id="avatar-file-input" accept="image/*" style="display:none"/>
        </label>
        <button class="btn-ghost" id="avatar-camera-btn" type="button" style="display:flex;align-items:center;gap:6px;padding:7px 14px">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
          Camera
        </button>
        ${me.avatar ? `<button class="btn-ghost" id="avatar-remove-btn" type="button" style="color:var(--red);border-color:rgba(248,113,113,.3)">Remove photo</button>` : ''}
      </div>
      <video id="avatar-video" style="display:none;width:160px;height:160px;border-radius:50%;object-fit:cover;border:2px solid var(--line2)" autoplay playsinline muted></video>
      <button id="avatar-snap-btn" type="button" class="btn-primary" style="display:none">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/></svg>
        Take photo
      </button>
      <p style="font-size:11px;color:var(--t4);text-align:center">Photo is stored as a small thumbnail (96×96).<br/>No extra storage costs.</p>
    </div>`,
    async () => {},
    'Done'
  );

  let cameraStream = null;

  $('modal-ok-btn').addEventListener('click', () => { stopCameraStream(); closeModal(); }, { once: true });
  $('modal-x').addEventListener('click', stopCameraStream);
  $('modal-cancel-btn')?.addEventListener('click', stopCameraStream);

  function stopCameraStream() {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    const vid = $('avatar-video');
    if (vid) { vid.style.display = 'none'; vid.srcObject = null; }
    const snap = $('avatar-snap-btn');
    if (snap) snap.style.display = 'none';
  }

  async function saveAvatarDataUrl(dataUrl) {
    $('avatar-preview').innerHTML = `<img src="${dataUrl}" style="width:100%;height:100%;object-fit:cover"/>`;
    await updateDoc(doc(db, 'users', me.uid), { avatar: dataUrl });
    me.avatar = dataUrl;
    allUsers[me.uid] = { ...allUsers[me.uid], avatar: dataUrl };
    renderUserStrip();
    showToast('Profile picture updated', 'success');
    stopCameraStream();
  }

  function handleAvatarFile(file) {
    if (!file || !file.type.startsWith('image/')) return;
    resizeToThumb(file, THUMB_SIZE, dataUrl => saveAvatarDataUrl(dataUrl));
  }

  $('avatar-file-input').addEventListener('change', e => handleAvatarFile(e.target.files[0]));

  // Camera via getUserMedia
  $('avatar-camera-btn').addEventListener('click', async () => {
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
      const vid = $('avatar-video');
      vid.srcObject = cameraStream;
      vid.style.display = '';
      $('avatar-preview').style.display = 'none';
      $('avatar-snap-btn').style.display = '';
    } catch (err) {
      // Fallback: use file input with capture
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'image/*'; inp.capture = 'user';
      inp.onchange = e => handleAvatarFile(e.target.files[0]);
      inp.click();
    }
  });

  $('avatar-snap-btn')?.addEventListener('click', () => {
    const vid = $('avatar-video');
    const canvas = document.createElement('canvas');
    canvas.width = THUMB_SIZE; canvas.height = THUMB_SIZE;
    const ctx = canvas.getContext('2d');
    const s = Math.min(vid.videoWidth, vid.videoHeight);
    const ox = (vid.videoWidth - s) / 2, oy = (vid.videoHeight - s) / 2;
    ctx.drawImage(vid, ox, oy, s, s, 0, 0, THUMB_SIZE, THUMB_SIZE);
    saveAvatarDataUrl(canvas.toDataURL('image/jpeg', 0.85));
    $('avatar-preview').style.display = '';
    $('avatar-snap-btn').style.display = 'none';
  });

  $('avatar-remove-btn')?.addEventListener('click', async () => {
    await updateDoc(doc(db, 'users', me.uid), { avatar: null });
    me.avatar = null;
    allUsers[me.uid] = { ...allUsers[me.uid], avatar: null };
    renderUserStrip();
    $('avatar-preview').innerHTML = me.username[0].toUpperCase();
    $('avatar-preview').style.display = '';
    showToast('Profile picture removed', 'success');
  });
}

// Resize image to a square thumbnail (dataURL)
function resizeToThumb(file, size, cb) {
  const reader = new FileReader();
  reader.onload = e => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext('2d');
      // Cover crop
      const s = Math.min(img.width, img.height);
      const ox = (img.width - s) / 2, oy = (img.height - s) / 2;
      ctx.drawImage(img, ox, oy, s, s, 0, 0, size, size);
      cb(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

// Compress/resize an image for chat sending
function compressImage(file, maxPx, quality, cb) {
  const reader = new FileReader();
  reader.onload = e => {
    const img = new Image();
    img.onload = () => {
      let w = img.width, h = img.height;
      if (w > maxPx || h > maxPx) {
        if (w > h) { h = Math.round(h * maxPx / w); w = maxPx; }
        else       { w = Math.round(w * maxPx / h); h = maxPx; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      canvas.toBlob(blob => cb(blob, w, h), 'image/jpeg', quality);
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

// ═══════════════════════════════════════════════════════════
//  ADMIN PANEL
// ═══════════════════════════════════════════════════════════

$('admin-btn').addEventListener('click', openAdminPanel);

function openAdminPanel() {
  $('admin-backdrop').style.display = 'flex';
  loadAdminUsers();
  loadAdminRooms();
  loadAdminSettings();
}

$('admin-close-btn').addEventListener('click', () => { $('admin-backdrop').style.display = 'none'; });
$('admin-backdrop').addEventListener('click', e => {
  if (e.target === $('admin-backdrop')) $('admin-backdrop').style.display = 'none';
});

document.querySelectorAll('.admin-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.admin-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.admin-pane').forEach(p => p.style.display = 'none');
    $('admin-pane-' + btn.dataset.atab).style.display = 'block';
  });
});

// ── Admin: Users ───────────────────────────────────────────
let adminUserFilter = '';
$('admin-user-search').addEventListener('input', function () {
  adminUserFilter = this.value.toLowerCase(); renderAdminUsers();
});

async function loadAdminUsers() {
  try {
    const snap = await getDocs(collection(db, 'users'));
    window._adminUsers = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderAdminUsers();
  } catch (err) {
    console.error('Failed to load admin users', err);
    window._adminUsers = [];
    $('admin-user-list').innerHTML = '<div class="sidebar-empty">Unable to load users.</div>';
    showToast('User list could not be loaded', 'error');
  }
}

function renderAdminUsers() {
  const users = (window._adminUsers || []).filter(u => {
    const username = String(u?.username || '').toLowerCase();
    const email = String(u?.email || '').toLowerCase();
    return !adminUserFilter || username.includes(adminUserFilter) || email.includes(adminUserFilter);
  });
  const list = $('admin-user-list');
  list.innerHTML = '';
  for (const u of users) {
    const isSelf = u.uid === me.uid;
    const row = document.createElement('div');
    row.className = 'admin-user-row';
    const username = String(u?.username || 'Unknown');
    const initial = username[0] ? username[0].toUpperCase() : '?';
    const avHtml = u.avatar
      ? `<img src="${escAttr(u.avatar)}" style="width:32px;height:32px;border-radius:50%;object-fit:cover;flex-shrink:0"/>`
      : `<div class="admin-user-av" style="background:${u.color || 'var(--bg5)'}33;color:${u.color || 'var(--t2)'}">${initial}</div>`;
    row.innerHTML = `
      ${avHtml}
      <div class="admin-user-info">
        <div class="admin-user-name">${escHtml(username)} ${u.role === 'admin' ? '<span class="role-pill role-admin">Creator</span>' : u.role === 'mod' ? '<span class="role-pill role-mod">Mod</span>' : ''}</div>
        <div class="admin-user-sub">${escHtml(u.email || '')} ${u.banned ? '· <span style="color:var(--red)">Banned</span>' : ''}</div>
      </div>
      <div class="admin-actions">
        <button class="admin-btn rename-user" data-uid="${u.uid}" data-username="${escAttr(username)}">Rename</button>
        ${!isSelf ? `
          ${u.role !== 'admin' && u.role !== 'mod' ? `<button class="admin-btn promote" data-uid="${u.uid}">Make Mod</button>` : ''}
          ${u.role === 'mod' ? `<button class="admin-btn demote" data-uid="${u.uid}">Remove Mod</button>` : ''}
          ${!u.banned ? `<button class="admin-btn ban" data-uid="${u.uid}">Ban</button>` : `<button class="admin-btn demote" data-uid="${u.uid}" data-action="unban">Unban</button>`}
        ` : ''}
      </div>`;
    row.querySelector('.promote')?.addEventListener('click', () => setUserRole(u.uid, 'mod'));
    row.querySelector('.demote')?.addEventListener('click', () => {
      if (row.querySelector('[data-action="unban"]')) setUserBan(u.uid, false);
      else setUserRole(u.uid, 'member');
    });
    row.querySelector('.ban')?.addEventListener('click', () => setUserBan(u.uid, true));
    row.querySelector('.rename-user')?.addEventListener('click', () => openRenameUserModal(u.uid, username));
    list.appendChild(row);
  }
}

async function setUserRole(uid, role) {
  await updateDoc(doc(db, 'users', uid), { role });
  if (uid === me.uid) { me.role = role; $('admin-btn').style.display = role === 'admin' || role === 'mod' ? 'flex' : 'none'; }
  await loadAdminUsers();
  showToast('Role updated', 'success');
}

async function setUserBan(uid, banned) {
  await updateDoc(doc(db, 'users', uid), { banned });
  await loadAdminUsers();
  showToast(banned ? 'User banned' : 'User unbanned', 'success');
}

// ── Admin: Rooms ───────────────────────────────────────────
async function loadAdminRooms() {
  const snap = await getDocs(collection(db, 'rooms'));
  const rooms = snap.docs.map(d => d.data()).sort((a,b) => a.name.localeCompare(b.name));
  const list = $('admin-room-list');
  list.innerHTML = '';
  for (const r of rooms) {
    const row = document.createElement('div');
    row.className = 'admin-room-row';
    row.innerHTML = `
      <span style="color:var(--t4);font-size:15px">#</span>
      <span class="admin-room-name">${escHtml(r.name)}</span>
      <label class="toggle" title="Chat open">
        <input type="checkbox" ${r.chatOpen !== false ? 'checked' : ''} data-room="${r.name}"/>
        <span class="track"><span class="thumb"></span></span>
      </label>
      ${me.role === 'admin' ? `
        <label class="toggle" title="Visible to members">
          <input class="room-visible-toggle" type="checkbox" ${r.hidden === true ? '' : 'checked'} data-room="${r.name}"/>
          <span class="track"><span class="thumb"></span></span>
        </label>` : ''}
      <button class="admin-btn delete" data-room="${escAttr(r.name)}">Delete</button>`;
    row.querySelector('input:not(.room-visible-toggle)').addEventListener('change', async function () {
      await updateDoc(doc(db, 'rooms', this.dataset.room), { chatOpen: this.checked });
      showToast(`#${this.dataset.room} ${this.checked ? 'opened' : 'locked'}`, 'info');
    });
    row.querySelector('.room-visible-toggle')?.addEventListener('change', async function () {
      await updateDoc(doc(db, 'rooms', this.dataset.room), { hidden: !this.checked });
      showToast(`#${this.dataset.room} ${this.checked ? 'visible' : 'hidden'}`, 'info');
    });
    row.querySelector('.delete').addEventListener('click', () => confirmDeleteRoom(r.name));
    list.appendChild(row);
  }
}

function confirmDeleteRoom(name) {
  if (me.role !== 'admin') { showToast('Only the creator can delete rooms', 'error'); return; }
  showModal('Delete Room',
    `<p class="admin-hint">Delete #${escHtml(name)} from the spaces list.</p>`,
    async () => {
      await deleteDoc(doc(db, 'rooms', name));
      if (activeConvo?.type === 'room' && activeConvo.id === name) activeConvo = null;
      closeModal(); await loadAdminRooms();
      showToast(`#${name} deleted`, 'success');
    }, 'Delete');
}

// ── Admin: Settings ────────────────────────────────────────
async function loadAdminSettings() {
  const snap = await getDoc(doc(db, 'settings', 'server'));
  const d = snap.exists() ? snap.data() : {};
  $('s-open-reg').checked     = d.openRegistration !== false;
  $('s-open-rooms').checked   = d.openRoomCreation !== false;
  $('s-announcement').value   = d.announcement     || '';
  $('s-site-name').value      = d.siteName         || 'niskychat';
  $('s-update-version').value = d.updateVersion    || '';
  $('s-update-title').value   = d.updateTitle      || '';
  $('s-update-body').value    = d.updateBody       || '';
  $('s-update-btn').value     = d.updateBtnText    || 'Got it';
}

$('admin-save-settings').addEventListener('click', async () => {
  const siteName      = $('s-site-name').value.trim()      || 'niskychat';
  const updateVersion = $('s-update-version').value.trim() || '';
  const updateTitle   = $('s-update-title').value.trim()   || '';
  const updateBody    = $('s-update-body').value.trim()    || '';
  const updateBtnText = $('s-update-btn').value.trim()     || 'Got it';
  await setDoc(doc(db, 'settings', 'server'), {
    openRegistration: $('s-open-reg').checked,
    openRoomCreation: $('s-open-rooms').checked,
    announcement:     $('s-announcement').value.trim(),
    siteName, updateVersion, updateTitle, updateBody, updateBtnText,
  }, { merge: true });
  showToast('Settings saved', 'success');
});

// ═══════════════════════════════════════════════════════════
//  CHANNELS / SIDEBAR
// ═══════════════════════════════════════════════════════════

function loadChannels() {
  onSnapshot(collection(db, 'rooms'), snap => {
    const canSeeHidden = me?.role === 'admin';
    const rooms = snap.docs
      .map(d => d.data())
      .filter(r => canSeeHidden || r.hidden !== true)
      .sort((a,b) => a.name.localeCompare(b.name));
    const list = $('channel-list');
    list.innerHTML = '';
    for (const room of rooms) {
      const el = document.createElement('div');
      el.className = 'ch-row' + (activeConvo?.type === 'room' && activeConvo.id === room.name ? ' active' : '');
      el.dataset.room = room.name;
      const locked = room.chatOpen === false;
      const hidden = room.hidden === true;
      el.innerHTML = `
        <span class="ch-hash">#</span>
        <span class="ch-name">${escHtml(room.name)}</span>
        ${hidden ? `<span class="ch-lock" title="Hidden"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M1 1l22 22"/></svg></span>` : ''}
        ${locked ? `<span class="ch-lock"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg></span>` : ''}`;
      el.addEventListener('click', () => openRoom(room.name));
      list.appendChild(el);
    }
    if (!activeConvo && rooms.length > 0) openRoom(rooms[0].name);
  });
}

$('add-room-btn').addEventListener('click', () => {
  const canCreate = me.role === 'admin' || me.role === 'mod' || serverSettings.openRoomCreation !== false;
  if (!canCreate) { showToast('Only admins and mods can create channels', 'error'); return; }
  showModal('New Channel', `
    <div class="field-label">Channel name</div>
    <input class="modal-input" id="m-room-name" placeholder="e.g. announcements" maxlength="32" autocomplete="off"/>`,
    async () => {
      const name  = $('m-room-name').value.trim();
      if (!name) return;
      const clean = name.toLowerCase().replace(/[^a-z0-9\-_]/g, '-').replace(/-+/g, '-');
      const ref   = doc(db, 'rooms', clean);
      if ((await getDoc(ref)).exists()) { showToast('Channel already exists', 'error'); return; }
      await setDoc(ref, { name: clean, createdAt: serverTimestamp(), createdBy: me.uid, chatOpen: true, hidden: false });
      closeModal(); openRoom(clean);
    });
  setTimeout(() => $('m-room-name')?.focus(), 50);
});

$('add-group-btn').addEventListener('click', () => {
  const users = Object.values(allUsers).filter(u => u.uid !== me.uid && !u.banned).sort((a,b) => a.username.localeCompare(b.username));
  if (!users.length) { showToast('No other people are available yet', 'info'); return; }
  showModal('New Group Chat', `
    <div class="field-label">Group name</div>
    <input class="modal-input" id="m-group-name" placeholder="e.g. Design review" maxlength="40" autocomplete="off"/>
    <div class="field-label" style="margin-top:14px">People</div>
    <div class="modal-user-list">
      ${users.map(u => `<label class="modal-user-choice"><input type="checkbox" value="${escAttr(u.uid)}"/><span>${escHtml(u.username)}</span></label>`).join('')}
    </div>`,
    async () => {
      const name = $('m-group-name').value.trim();
      const picked = [...document.querySelectorAll('.modal-user-choice input:checked')].map(i => i.value);
      if (!name) { $('m-group-name').focus(); return; }
      if (picked.length < 2) { showToast('Pick at least two people for a group chat', 'error'); return; }
      const participants = [...new Set([me.uid, ...picked])];
      const ref = doc(collection(db, 'dms'));
      await setDoc(ref, { type: 'group', name, participants, createdBy: me.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      closeModal(); openGroup({ id: ref.id, name, participants });
    }, 'Create');
  setTimeout(() => $('m-group-name')?.focus(), 50);
});

function openRoom(name) {
  activeConvo = { type: 'room', id: name, name };
  $('chat-header-icon').textContent = '#';
  $('chat-header-name').textContent = name;
  $('chat-header-meta').textContent = 'public channel';
  $('members-panel').classList.remove('visible');
  renderHeaderActions();
  refreshActive();
  loadMessages();
  stopTyping();
  listenTyping();
  updateInputState();
  cancelReply();
  markRead();
  listenReadReceipts();
  if (window.innerWidth <= 640) closeSidebar();
}

function listenConversations() {
  if (unsubConvos) unsubConvos();
  const q = query(collection(db, 'dms'), where('participants', 'array-contains', me.uid));
  unsubConvos = onSnapshot(q, snap => {
    groupConvos = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(c => c.type === 'group')
      .sort((a,b) => (b.updatedAt?.toMillis?.() || 0) - (a.updatedAt?.toMillis?.() || 0));
    if (activeConvo?.type === 'group') {
      const fresh = groupConvos.find(c => c.id === activeConvo.id);
      if (fresh) {
        activeConvo.name = fresh.name || 'Group chat';
        activeConvo.participants = Array.isArray(fresh.participants) ? fresh.participants : [];
        $('chat-header-name').textContent = activeConvo.name;
        $('chat-header-meta').textContent = `${activeConvo.participants.length} members`;
        renderMembersPanel(); renderHeaderActions();
      }
    }
    renderGroupList();
  });
}

function renderGroupList() {
  const list = $('group-list');
  list.innerHTML = '';
  if (!groupConvos.length) { list.innerHTML = '<div class="sidebar-empty">No groups yet</div>'; return; }
  for (const convo of groupConvos) {
    const count = Array.isArray(convo.participants) ? convo.participants.length : 0;
    const el = document.createElement('div');
    el.className = 'ch-row' + (activeConvo?.type === 'group' && activeConvo.id === convo.id ? ' active' : '');
    el.dataset.convo = convo.id;
    el.innerHTML = `<span class="ch-hash">G</span><span class="ch-name">${escHtml(convo.name || 'Group chat')}</span><span class="chat-header-sub">${count}</span>`;
    el.addEventListener('click', () => openGroup(convo));
    list.appendChild(el);
  }
}

function openGroup(convo) {
  const participants = Array.isArray(convo.participants) ? convo.participants : [];
  activeConvo = { type: 'group', id: convo.id, name: convo.name || 'Group chat', participants };
  $('chat-header-icon').textContent = 'G';
  $('chat-header-name').textContent = activeConvo.name;
  $('chat-header-meta').textContent = `${participants.length} members`;
  $('members-panel').classList.add('visible');
  renderHeaderActions(); refreshActive(); renderMembersPanel();
  loadMessages(); stopTyping(); listenTyping(); updateInputState();
  cancelReply();
  markRead();
  listenReadReceipts();
  if (window.innerWidth <= 640) closeSidebar();
}

// ═══════════════════════════════════════════════════════════
//  USERS / DMs
// ═══════════════════════════════════════════════════════════

function listenAllUsers() {
  if (unsubUsers) unsubUsers();
  unsubUsers = onSnapshot(collection(db, 'users'), snap => {
    snap.docs.forEach(d => { allUsers[d.id] = d.data(); });
    renderDmList(); renderGroupList(); renderMembersPanel();
    // Start listeners for any new users
    Object.values(allUsers).filter(u => u.uid !== me?.uid).forEach(u => {
      const dmId = makeDmId(me?.uid || '', u.uid);
      if (me && !dmUnsubMap[dmId]) listenDmLastMsg(dmId, u.uid);
    });
  });
}

function userAvHtml(u, size = 26) {
  if (u?.avatar) return `<img src="${escAttr(u.avatar)}" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;flex-shrink:0"/>`;
  const initial = (u?.username || '?')[0].toUpperCase();
  return `<div class="dm-av" style="width:${size}px;height:${size}px;background:${u?.color||'#888'}33;color:${u?.color||'#888'}">${initial}</div>`;
}

function wireDmSearch() {
  const inp = $('dm-search-input');
  const clr = $('dm-search-clear');
  if (!inp) return;
  inp.addEventListener('input', () => {
    dmSearchQuery = inp.value.trim().toLowerCase();
    clr.style.display = dmSearchQuery ? '' : 'none';
    renderDmList();
  });
  clr.addEventListener('click', () => {
    inp.value = '';
    dmSearchQuery = '';
    clr.style.display = 'none';
    inp.focus();
    renderDmList();
  });
}

function renderDmList() {
  const list = $('dm-list'), hiddenList = $('hidden-dm-list'), hiddenGroup = $('hidden-dm-group');
  list.innerHTML = ''; hiddenList.innerHTML = '';
  const hidden = getHiddenDms();

  let users = Object.values(allUsers).filter(u => u.uid !== me.uid);

  // Filter by search query
  if (dmSearchQuery) {
    users = users.filter(u => String(u?.username || '').toLowerCase().includes(dmSearchQuery));
  }

  // Sort: unread first, then online, then most recent message, then alpha
  users.sort((a, b) => {
    const aDmId = makeDmId(me.uid, a.uid);
    const bDmId = makeDmId(me.uid, b.uid);
    const aUnread = dmUnread[aDmId] ? 1 : 0;
    const bUnread = dmUnread[bDmId] ? 1 : 0;
    if (bUnread !== aUnread) return bUnread - aUnread;
    const aOnline = a.online ? 1 : 0;
    const bOnline = b.online ? 1 : 0;
    if (bOnline !== aOnline) return bOnline - aOnline;
    const aTime = dmLastMsgTime[aDmId] || 0;
    const bTime = dmLastMsgTime[bDmId] || 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.username.localeCompare(b.username);
  });

  // Start listeners for DMs we haven't subscribed to yet
  users.forEach(u => {
    const dmId = makeDmId(me.uid, u.uid);
    if (!dmUnsubMap[dmId]) listenDmLastMsg(dmId, u.uid);
  });

  for (const u of users) {
    const dmId    = makeDmId(me.uid, u.uid);
    const isUnread = !!dmUnread[dmId];
    const isActive = activeConvo?.type === 'dm' && activeConvo.id === dmId;
    const el = document.createElement('div');
    el.className = 'dm-row' + (isActive ? ' active' : '') + (isUnread && !isActive ? ' dm-unread' : '');
    el.dataset.convo = dmId;

    const avEl = u.avatar
      ? `<img src="${escAttr(u.avatar)}" class="dm-av-img"/>`
      : `<div class="dm-av" style="background:${u.color}33;color:${u.color}">${u.username[0].toUpperCase()}</div>`;

    el.innerHTML = `
      <div class="dm-av-wrap">
        ${avEl}
        ${u.online ? '<span class="dm-presence online"></span>' : '<span class="dm-presence"></span>'}
      </div>
      <span class="dm-username">${escHtml(u.username)}</span>
      ${isUnread && !isActive ? '<span class="dm-unread-dot"></span>' : ''}
      <button class="row-action" title="${hidden.includes(dmId) ? 'Show DM' : 'Hide DM'}">
        ${hidden.includes(dmId)
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M1 1l22 22"/></svg>'}
      </button>`;
    el.addEventListener('click', () => openDm(u));
    el.querySelector('.row-action').addEventListener('click', e => { e.stopPropagation(); toggleHiddenDm(dmId); });
    (hidden.includes(dmId) ? hiddenList : list).appendChild(el);
  }

  hiddenGroup.style.display = hiddenList.children.length ? '' : 'none';
  hiddenGroup.classList.toggle('collapsed', isHiddenDmsCollapsed());

  if (!list.children.length) {
    list.innerHTML = dmSearchQuery
      ? `<div class="sidebar-empty">No results for "${escHtml(dmSearchQuery)}"</div>`
      : '<div class="sidebar-empty">No direct messages</div>';
  }
}

// Listen to the last message of a DM to detect unread
function listenDmLastMsg(dmId, otherUid) {
  if (dmUnsubMap[dmId]) return; // already listening
  const msgCol = collection(doc(db, 'dms', dmId), 'messages');
  const q = query(msgCol, orderBy('createdAt', 'desc'), limit(1));

  const unsub = onSnapshot(q, snap => {
    if (snap.empty) return;
    const last = snap.docs[0].data();
    const ts   = last.createdAt?.toMillis?.() || 0;
    dmLastMsgTime[dmId] = ts;

    // Unread if: last message is from the other person AND
    // it's newer than our last read time for this DM
    if (last.uid === otherUid) {
      const readRef = doc(collection(doc(db, 'dms', dmId), 'read'), me.uid);
      getDoc(readRef).then(rsnap => {
        const readAt = rsnap.exists() ? (rsnap.data().readAt?.toMillis?.() || 0) : 0;
        const wasUnread = !!dmUnread[dmId];
        dmUnread[dmId] = ts > readAt;
        if (dmUnread[dmId] !== wasUnread) renderDmList();
      }).catch(() => {
        dmUnread[dmId] = true;
        renderDmList();
      });
    } else {
      // Last message is ours — not unread
      if (dmUnread[dmId]) { dmUnread[dmId] = false; renderDmList(); }
    }
  });

  dmUnsubMap[dmId] = unsub;
}

function renderHeaderActions() {
  const target = $('chat-header-right');
  target.innerHTML = '';
  if (activeConvo?.type !== 'group') return;
  target.innerHTML = `
    <button class="header-action" id="group-rename-btn">Rename</button>
    <button class="header-action" id="group-add-people-btn">Add people</button>
    <button class="header-action danger" id="group-leave-btn">Leave</button>
    ${(me.role === 'admin' && activeConvo.participants?.includes(me.uid))
      ? '<button class="header-action danger" id="group-delete-btn">Delete</button>' : ''}`;
  $('group-rename-btn').addEventListener('click', openRenameGroupModal);
  $('group-add-people-btn').addEventListener('click', openAddPeopleModal);
  $('group-leave-btn').addEventListener('click', openLeaveGroupModal);
  $('group-delete-btn')?.addEventListener('click', openDeleteGroupModal);
}

function renderMembersPanel() {
  const list = $('members-list');
  list.innerHTML = '';
  if (activeConvo?.type !== 'group') return;
  let users = Object.values(allUsers).filter(u => u.uid !== me.uid);
  if (activeConvo?.type === 'group') users = users.filter(u => activeConvo.participants?.includes(u.uid));
  users.sort((a,b) => (b.online ? 1 : 0) - (a.online ? 1 : 0));
  for (const u of users) {
    const el = document.createElement('div');
    el.className = 'member-row';
    const avHtml = u.avatar
      ? `<img src="${escAttr(u.avatar)}" style="width:28px;height:28px;border-radius:50%;object-fit:cover;flex-shrink:0"/>`
      : `<div class="member-av ${u.online ? 'online' : ''}" style="background:${u.color}33;color:${u.color}">${u.username[0].toUpperCase()}</div>`;
    el.innerHTML = `${avHtml}<span class="member-name">${escHtml(u.username)}</span>`;
    el.addEventListener('click', () => openDm(u));
    list.appendChild(el);
  }
}

function toggleHiddenDm(dmId) {
  const hidden = getHiddenDms();
  setHiddenDms(hidden.includes(dmId) ? hidden.filter(id => id !== dmId) : [...hidden, dmId]);
  renderDmList();
}

$('hidden-dm-toggle').addEventListener('click', e => {
  e.stopPropagation();
  const next = !isHiddenDmsCollapsed();
  localStorage.setItem(HIDDEN_DMS_COLLAPSED_KEY, String(next));
  $('hidden-dm-group').classList.toggle('collapsed', next);
});

function openRenameGroupModal() {
  if (activeConvo?.type !== 'group') return;
  showModal('Rename Group', `
    <div class="field-label">Group name</div>
    <input class="modal-input" id="m-group-rename" maxlength="40" value="${escAttr(activeConvo.name)}" autocomplete="off"/>`,
    async () => {
      const name = $('m-group-rename').value.trim();
      if (!name) { $('m-group-rename').focus(); return; }
      await updateDoc(doc(db, 'dms', activeConvo.id), { name, updatedAt: serverTimestamp() });
      activeConvo.name = name; $('chat-header-name').textContent = name;
      closeModal(); showToast('Group renamed', 'success');
    }, 'Save');
  setTimeout(() => $('m-group-rename')?.focus(), 50);
}

function openAddPeopleModal() {
  if (activeConvo?.type !== 'group') return;
  const current = new Set(activeConvo.participants || []);
  const users = Object.values(allUsers).filter(u => u.uid !== me.uid && !current.has(u.uid) && !u.banned).sort((a,b) => a.username.localeCompare(b.username));
  if (!users.length) { showToast('Everyone available is already in this group', 'info'); return; }
  showModal('Add People', `
    <div class="field-label">People</div>
    <div class="modal-user-list">
      ${users.map(u => `<label class="modal-user-choice"><input type="checkbox" value="${escAttr(u.uid)}"/><span>${escHtml(u.username)}</span></label>`).join('')}
    </div>`,
    async () => {
      const picked = [...document.querySelectorAll('.modal-user-choice input:checked')].map(i => i.value);
      if (!picked.length) { showToast('Pick at least one person', 'error'); return; }
      const participants = [...new Set([...(activeConvo.participants || []), ...picked])];
      await updateDoc(doc(db, 'dms', activeConvo.id), { participants, updatedAt: serverTimestamp() });
      activeConvo.participants = participants;
      $('chat-header-meta').textContent = `${participants.length} members`;
      closeModal(); renderMembersPanel(); renderHeaderActions();
      showToast('People added', 'success');
    }, 'Add');
}

function openLeaveGroupModal() {
  if (activeConvo?.type !== 'group') return;
  if (!activeConvo.participants?.includes(me.uid)) { showToast('You are not in this group', 'error'); return; }
  const groupId   = activeConvo.id;
  const groupName = activeConvo.name;
  const remaining = (activeConvo.participants || []).filter(uid => uid !== me.uid);

  showModal('Leave group', `
    <p style="color:var(--t2);margin-bottom:6px">Leave <strong style="color:var(--t1)">${escHtml(groupName)}</strong>?</p>
    <p style="color:var(--t3);font-size:13px">${remaining.length === 0
      ? 'You are the last member. The group will be deleted.'
      : `${remaining.length} member${remaining.length !== 1 ? 's' : ''} will remain.`}
    </p>`,
    async () => {
      if (remaining.length === 0) {
        // Last person — delete the whole group
        await deleteDoc(doc(db, 'dms', groupId));
      } else {
        // Remove self from participants
        await updateDoc(doc(db, 'dms', groupId), {
          participants: remaining,
          updatedAt: serverTimestamp(),
        });
      }
      activeConvo = null;
      closeModal();
      $('members-panel').classList.remove('visible');
      renderHeaderActions();
      $('chat-header-icon').textContent = '#';
      $('chat-header-name').textContent = '—';
      $('chat-header-meta').textContent = '';
      $('messages-wrap').innerHTML = `<div class="empty-chat"><div class="empty-title">Pick a space or chat</div></div>`;
      if (unsubMsgs) { unsubMsgs(); unsubMsgs = null; }
      showToast(`Left ${groupName}`, 'success');
    }, 'Leave');
}

function openDeleteGroupModal() {
  if (activeConvo?.type !== 'group') return;
  if (me.role !== 'admin' || !activeConvo.participants?.includes(me.uid)) { showToast('Only creators in this group can delete it', 'error'); return; }
  const groupId = activeConvo.id;
  showModal('Delete Group', `<p class="admin-hint">Delete ${escHtml(activeConvo.name)} for all members.</p>`,
    async () => {
      await deleteDoc(doc(db, 'dms', groupId));
      activeConvo = null; closeModal();
      $('members-panel').classList.remove('visible'); renderHeaderActions();
      $('chat-header-icon').textContent = '#'; $('chat-header-name').textContent = '—'; $('chat-header-meta').textContent = '';
      $('messages-wrap').innerHTML = `<div class="empty-chat"><div class="empty-title">Pick a space or chat</div></div>`;
      showToast('Group deleted', 'success');
    }, 'Delete');
}

async function openDm(user) {
  const dmId = makeDmId(me.uid, user.uid);
  // Clear unread for this DM immediately
  if (dmUnread[dmId]) { dmUnread[dmId] = false; renderDmList(); }
  activeConvo = { type: 'dm', id: dmId, name: user.username, otherId: user.uid };
  const u = allUsers[user.uid] || user;
  const avHtml = u.avatar
    ? `<img src="${escAttr(u.avatar)}" style="width:28px;height:28px;border-radius:50%;object-fit:cover"/>`
    : `<div style="width:28px;height:28px;border-radius:50%;background:${user.color}33;color:${user.color};display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700">${user.username[0].toUpperCase()}</div>`;
  $('chat-header-icon').innerHTML   = avHtml;
  $('chat-header-name').textContent = user.username;
  $('chat-header-meta').textContent = 'direct message';
  $('members-panel').classList.remove('visible');
  renderHeaderActions(); refreshActive();
  try {
    await setDoc(doc(db, 'dms', dmId), { type: 'dm', participants: [me.uid, user.uid], updatedAt: serverTimestamp() }, { merge: true });
  } catch (_) {}
  loadMessages(); stopTyping(); listenTyping(); updateInputState();
  cancelReply();
  markRead();
  listenReadReceipts();
  if (window.innerWidth <= 640) closeSidebar();
}

function makeDmId(a, b) { return [a, b].sort().join('__'); }

// ═══════════════════════════════════════════════════════════
//  INPUT STATE
// ═══════════════════════════════════════════════════════════

function updateInputState() {
  if (!activeConvo) return;
  const isAdmin = me.role === 'admin' || me.role === 'mod';
  if (activeConvo.type === 'room') {
    onSnapshot(doc(db, 'rooms', activeConvo.id), snap => {
      const open = snap.exists() ? snap.data().chatOpen !== false : true;
      const canChat = open || isAdmin;
      $('input-area').style.display  = canChat ? '' : 'none';
      $('locked-bar').style.display  = canChat ? 'none' : '';
      if (canChat) {
        $('msg-input').disabled = false;
        $('msg-input').placeholder = `Message #${activeConvo.name}`;
        $('send-btn').disabled = false;
      }
    });
  } else {
    $('input-area').style.display = '';
    $('locked-bar').style.display = 'none';
    $('msg-input').disabled = false;
    $('msg-input').placeholder = `Message ${activeConvo.name}`;
    $('send-btn').disabled = false;
  }
}

// ═══════════════════════════════════════════════════════════
//  MESSAGES
// ═══════════════════════════════════════════════════════════

function getMsgColRef() {
  if (!activeConvo) return null;
  const base = activeConvo.type === 'room' ? doc(db, 'rooms', activeConvo.id) : doc(db, 'dms', activeConvo.id);
  return collection(base, 'messages');
}

function loadMessages() {
  if (unsubMsgs) unsubMsgs();
  $('messages-wrap').innerHTML = '<div class="loading-msgs"><div class="spinner"></div> Loading…</div>';
  const ref = getMsgColRef();
  if (!ref) return;
  const q = query(ref, orderBy('createdAt', 'desc'), limit(MSG_LIMIT));
  unsubMsgs = onSnapshot(q, snap => {
    const msgs = snap.docs.map(d => ({ id: d.id, ...d.data() })).reverse();
    renderMessages(msgs);
  });
}

function renderMessages(msgs) {
  const wrap = $('messages-wrap');
  const announce = serverSettings.announcement;
  let html = '';

  if (announce) {
    html += `<div class="announce-bar">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
      ${escHtml(announce)}
    </div>`;
  }

  if (msgs.length === 0) {
    html += `<div class="empty-chat">
      <div class="empty-icon">${activeConvo?.type === 'dm' ? '💬' : activeConvo?.type === 'group' ? 'G' : '📢'}</div>
      <div class="empty-title">${activeConvo?.type === 'dm' ? 'Start a conversation' : activeConvo?.type === 'group' ? escHtml(activeConvo?.name || 'Group chat') : '#' + escHtml(activeConvo?.name || '')}</div>
      <div class="empty-sub">Be the first to send a message!</div>
    </div>`;
    wrap.innerHTML = html;
    return;
  }

  let lastDate = '', lastUid = '', lastTs = 0;
  const GAP = 5 * 60 * 1000;

  // Track new messages for notifications
  const newMsgIds = new Set(msgs.map(m => m.id));
  const brandNew  = msgs.filter(m => !lastMsgIds.has(m.id) && lastMsgIds.size > 0);
  brandNew.forEach(msg => {
    if (msg.uid === me?.uid) return;
    const ts = msg.createdAt?.toMillis?.() || 0;
    if (ts < Date.now() - 10000) return; // ignore old msgs
    const isMention = (msg.text || '').toLowerCase().includes(`@${me?.username?.toLowerCase()}`);
    const isDm      = activeConvo?.type === 'dm';
    const isPing    = isMention || isDm;
    // Always notify — pings get the louder treatment, regular messages get quiet bell
    pushNotification(
      isDm       ? `DM from ${msg.username}` :
      isMention  ? `${msg.username} mentioned you` :
                   `${msg.username} in #${activeConvo?.name}`,
      msg.text || '[image]',
      activeConvo,
      isPing
    );
  });
  lastMsgIds = newMsgIds;

  for (const msg of msgs) {
    const ts  = msg.createdAt?.toDate?.() || new Date();
    const day = ts.toLocaleDateString('en-US', { weekday:'long', month:'long', day:'numeric' });

    if (day !== lastDate) {
      lastDate = day; lastUid = '';
      html += `<div class="day-sep">${day}</div>`;
    }

    const cont   = msg.uid === lastUid && (ts - lastTs) < GAP && msg.type !== 'image' && !msg.replyTo;
    lastUid = msg.uid; lastTs = ts;

    const isSelf = msg.uid === me?.uid;
    const color  = msg.color || 'var(--purple)';
    const tStr   = ts.toLocaleTimeString('en-US', { hour:'2-digit', minute:'2-digit' });
    const uData  = allUsers[msg.uid] || {};
    const role   = uData.role || msg.role || '';
    const roleBadge = role === 'admin' ? '<span class="role-pill role-admin">Creator</span>'
                    : role === 'mod'   ? '<span class="role-pill role-mod">Mod</span>' : '';

    const deleteBtn = me?.role === 'admin'
      ? `<button class="msg-delete-btn" data-msg-id="${escAttr(msg.id)}" title="Delete">Delete</button>` : '';
    const replyBtn  = `<button class="msg-reply-btn" data-msg-id="${escAttr(msg.id)}" data-username="${escAttr(msg.username)}" data-text="${escAttr((msg.text||'[image]').slice(0,80))}" title="Reply">Reply</button>`;

    // Avatar html
    const avData = allUsers[msg.uid] || {};
    const avHtml = avData.avatar
      ? `<img src="${escAttr(avData.avatar)}" class="msg-av" style="width:36px;height:36px;border-radius:50%;object-fit:cover;cursor:pointer;flex-shrink:0;margin-top:2px" data-uid="${escAttr(msg.uid)}" data-uname="${escAttr(msg.username)}" data-color="${escAttr(color)}"/>`
      : `<div class="msg-av" style="background:${color}33;color:${color}" data-uid="${escAttr(msg.uid)}" data-uname="${escAttr(msg.username)}" data-color="${escAttr(color)}">${(msg.username||'?')[0].toUpperCase()}</div>`;

    // Reply quote
    const replyQuote = msg.replyTo ? `<div class="reply-quote" data-reply-id="${escAttr(msg.replyTo.id)}">
      <span class="reply-quote-author">↩ ${escHtml(msg.replyTo.username)}</span>
      <span class="reply-quote-text">${escHtml((msg.replyTo.text||'[image]').slice(0,80))}</span>
    </div>` : '';

    if (msg.type === 'image') {
      const caption = msg.text ? `<div class="msg-caption">${formatText(msg.text)}</div>` : '';
      html += `<div class="msg-group">
        <div class="msg-row" data-msg-id="${escAttr(msg.id)}">
          ${avHtml}
          <div class="msg-body">
            <div class="msg-meta">
              <span class="msg-author ${isSelf?'is-self':''}" style="color:${color}" data-uid="${escAttr(msg.uid)}" data-uname="${escAttr(msg.username)}" data-color="${escAttr(color)}">${escHtml(msg.username)}</span>
              ${roleBadge}<span class="msg-ts">${tStr}</span>${replyBtn}${deleteBtn}
            </div>
            ${replyQuote}
            <div class="msg-image-wrap"><img class="msg-image" src="${escAttr(msg.imageUrl)}" data-url="${escAttr(msg.imageUrl)}" loading="lazy" alt="image"/></div>
            ${caption}
          </div>
        </div>
      </div>`;
      lastUid = '';
    } else if (!cont) {
      html += `<div class="msg-group">
        <div class="msg-row" data-msg-id="${escAttr(msg.id)}">
          ${avHtml}
          <div class="msg-body">
            <div class="msg-meta">
              <span class="msg-author ${isSelf?'is-self':''}" style="color:${color}" data-uid="${escAttr(msg.uid)}" data-uname="${escAttr(msg.username)}" data-color="${escAttr(color)}">${escHtml(msg.username)}</span>
              ${roleBadge}<span class="msg-ts">${tStr}</span>${replyBtn}${deleteBtn}
            </div>
            ${replyQuote}
            <div class="msg-text">${formatText(msg.text)}</div>
          </div>
        </div>
      </div>`;
    } else {
      html += `<div class="msg-cont" data-msg-id="${escAttr(msg.id)}">
        <span class="msg-cont-gutter">${tStr}</span>
        <div class="msg-text">${formatText(msg.text)}</div>
        ${replyBtn}${deleteBtn}
      </div>`;
    }
  }

  wrap.innerHTML = html;

  // Click: username → @ping into input OR open DM
  wrap.querySelectorAll('.msg-author, .msg-av').forEach(el => {
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => {
      const uid   = el.dataset.uid;
      const uname = el.dataset.uname || allUsers[uid]?.username;
      const col   = el.dataset.color || allUsers[uid]?.color || 'var(--purple)';
      if (uid && uid !== me.uid) {
        // Insert @mention into input
        const inp = $('msg-input');
        const at = `@${uname} `;
        inp.value = inp.value ? inp.value + at : at;
        inp.focus();
        autoResize();
      }
    });
  });

  // Image lightbox
  wrap.querySelectorAll('.msg-image').forEach(img => img.addEventListener('click', () => openLightbox(img.dataset.url)));

  // Delete
  wrap.querySelectorAll('.msg-delete-btn').forEach(btn => {
    btn.addEventListener('click', e => { e.stopPropagation(); deleteMessage(btn.dataset.msgId); });
  });

  // Reply
  wrap.querySelectorAll('.msg-reply-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      startReply({ id: btn.dataset.msgId, username: btn.dataset.username, text: btn.dataset.text });
    });
  });

  // Click reply quote → scroll to original
  wrap.querySelectorAll('.reply-quote').forEach(el => {
    el.addEventListener('click', () => {
      const target = wrap.querySelector(`[data-msg-id="${el.dataset.replyId}"]`);
      if (target) { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); target.classList.add('msg-highlight'); setTimeout(() => target.classList.remove('msg-highlight'), 1500); }
    });
  });

  // Read receipts: render avatars under last message
  renderReadReceipts(wrap);

  scrollBottom();
}

// ── Reply system ──────────────────────────────────────────
function startReply(msg) {
  replyingTo = msg;
  const bar = $('reply-bar');
  bar.style.display = 'flex';
  $('reply-bar-author').textContent = `Replying to ${msg.username}`;
  $('reply-bar-text').textContent = msg.text;
  $('msg-input').focus();
}

function cancelReply() {
  replyingTo = null;
  const bar = $('reply-bar');
  if (bar) bar.style.display = 'none';
}

$('reply-bar-cancel').addEventListener('click', cancelReply);

async function deleteMessage(msgId) {
  if (me?.role !== 'admin') { showToast('Only the creator can delete messages', 'error'); return; }
  const ref = getMsgColRef();
  if (!ref || !msgId) return;
  try { await deleteDoc(doc(ref, msgId)); showToast('Message deleted', 'success'); }
  catch (err) { showToast('Failed to delete: ' + (err.message || err.code), 'error'); }
}

function formatText(text) {
  if (!text) return '';
  let t = escHtml(text);
  t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/\*(.+?)\*/g, '<em>$1</em>');
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  if (me) t = t.replace(new RegExp(`@${me.username}\\b`, 'gi'), `<strong class="ping-highlight">@${me.username}</strong>`);
  // Highlight all @mentions
  t = t.replace(/@([a-zA-Z0-9_\-. ]+)/g, (match, name) => {
    const isMe = me && name.toLowerCase() === me.username.toLowerCase();
    return isMe ? match : `<span class="mention">@${escHtml(name)}</span>`;
  });
  return t;
}

function scrollBottom(smooth = false) {
  const w = $('messages-wrap');
  w.scrollTo({ top: w.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
}

// ═══════════════════════════════════════════════════════════
//  SEND MESSAGE
// ═══════════════════════════════════════════════════════════

const msgInput = $('msg-input');
const sendBtn  = $('send-btn');

sendBtn.addEventListener('click', sendMessage);

msgInput.addEventListener('keydown', e => {
  // If mention dropdown is open, handle nav keys
  if (mentionDropOpen) {
    const items = document.querySelectorAll('.mention-drop-item');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionIndex = Math.min(mentionIndex + 1, items.length - 1);
      items.forEach((el, i) => el.classList.toggle('active', i === mentionIndex));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionIndex = Math.max(mentionIndex - 1, 0);
      items.forEach((el, i) => el.classList.toggle('active', i === mentionIndex));
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const active = items[mentionIndex];
      if (active) active.click();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMentionDrop();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});

msgInput.addEventListener('input', () => {
  autoResize();
  updateTypingIndicator();
  handleMentionInput();
});

// Close dropdown when clicking outside
document.addEventListener('click', e => {
  if (!e.target.closest('#mention-dropdown') && e.target !== msgInput) closeMentionDrop();
});

function autoResize() {
  msgInput.style.height = 'auto';
  msgInput.style.height = Math.min(msgInput.scrollHeight, 120) + 'px';
}

// promisify the callback-based compressImage
function compressImageAsync(file, maxPx, quality) {
  return new Promise((resolve, reject) => {
    try { compressImage(file, maxPx, quality, resolve); }
    catch (e) { reject(e); }
  });
}

async function sendMessage() {
  const text = msgInput.value.trim();
  if (!text && !pendingFile) return;
  if (!activeConvo) return;

  const replyData  = replyingTo ? { id: replyingTo.id, username: replyingTo.username, text: replyingTo.text } : null;
  const hasImage   = !!pendingFile;
  const imageFile  = pendingFile;

  msgInput.value = '';
  autoResize();
  sendBtn.disabled = true;
  sendBtn.style.opacity = '0.5';
  clearTypingState();
  cancelReply();
  if (hasImage) clearPendingFile();

  try {
    // Snapshot convo ref before any awaits
    const ref     = getMsgColRef();
    const convoId = activeConvo.id;
    const convoType = activeConvo.type;

    if (convoType === 'dm') {
      await setDoc(doc(db, 'dms', convoId), {
        type: 'dm', participants: [me.uid, activeConvo.otherId], updatedAt: serverTimestamp()
      }, { merge: true });
    } else if (convoType === 'group') {
      await setDoc(doc(db, 'dms', convoId), {
        type: 'group', name: activeConvo.name, participants: activeConvo.participants, updatedAt: serverTimestamp()
      }, { merge: true });
    }

    if (hasImage && imageFile) {
      // Compress → upload → write message doc (all awaited in sequence)
      const blob     = await compressImageAsync(imageFile, IMG_MAX_PX, IMG_QUALITY);
      const imageUrl = await uploadImage(blob, imageFile.name);
      await addDoc(ref, {
        type: 'image', imageUrl, text: text || '',
        uid: me.uid, username: me.username, color: me.color, role: me.role,
        replyTo: replyData, createdAt: serverTimestamp(),
      });
    } else {
      await addDoc(ref, {
        type: 'text', text,
        uid: me.uid, username: me.username, color: me.color, role: me.role,
        replyTo: replyData, createdAt: serverTimestamp(),
      });
    }

    scrollBottom(true);
    markRead();
  } catch (err) {
    console.error('sendMessage error:', err);
    showToast('Failed to send: ' + (err.message || err.code || 'unknown error'), 'error');
  } finally {
    sendBtn.disabled = false;
    sendBtn.style.opacity = '';
    msgInput.focus();
  }
}

// ═══════════════════════════════════════════════════════════
//  IMAGE UPLOAD (with compression + camera)
// ═══════════════════════════════════════════════════════════

function handleImageFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) { showToast('Only images supported', 'error'); return; }
  if (file.size > MAX_MB * 1024 * 1024) { showToast(`Max image size is ${MAX_MB}MB`, 'error'); return; }
  if (!activeConvo) { showToast('Select a channel or DM first', 'error'); return; }
  pendingFile = file;
  $('preview-img').src = URL.createObjectURL(file);
  $('preview-name').textContent = file.name;
  $('upload-progress-fill').style.width = '0%';
  $('upload-preview').style.display = 'flex';
}

$('img-file-input').addEventListener('change', e => { handleImageFile(e.target.files[0]); $('img-file-input').value = ''; });

// Camera button — use getUserMedia, fallback to file input with capture
$('img-camera-btn').addEventListener('click', async () => {
  if (!activeConvo) { showToast('Select a channel or DM first', 'error'); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    openCameraCapture(stream);
  } catch (err) {
    // Fallback: file input with capture attribute
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/*'; inp.capture = 'environment';
    inp.onchange = e => { handleImageFile(e.target.files[0]); };
    inp.click();
  }
});

function openCameraCapture(stream) {
  const overlay = document.createElement('div');
  overlay.id = 'camera-overlay';
  overlay.innerHTML = `
    <div class="camera-card">
      <video id="camera-vid" autoplay playsinline muted style="width:100%;border-radius:10px;max-height:60vh;object-fit:cover"></video>
      <div class="camera-actions">
        <button class="camera-cancel" id="camera-cancel-btn">Cancel</button>
        <button class="camera-snap" id="camera-snap-btn">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/></svg>
        </button>
        <div style="width:80px"></div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('visible'));
  const vid = overlay.querySelector('#camera-vid');
  vid.srcObject = stream;

  function close() {
    stream.getTracks().forEach(t => t.stop());
    overlay.classList.remove('visible');
    setTimeout(() => overlay.remove(), 250);
  }

  overlay.querySelector('#camera-cancel-btn').addEventListener('click', close);

  overlay.querySelector('#camera-snap-btn').addEventListener('click', () => {
    const canvas = document.createElement('canvas');
    canvas.width = vid.videoWidth; canvas.height = vid.videoHeight;
    canvas.getContext('2d').drawImage(vid, 0, 0);
    canvas.toBlob(blob => {
      if (blob) handleImageFile(new File([blob], 'camera.jpg', { type: 'image/jpeg' }));
      close();
    }, 'image/jpeg', 0.92);
  });
}
$('preview-cancel').addEventListener('click', clearPendingFile);

function clearPendingFile() {
  pendingFile = null;
  $('upload-preview').style.display = 'none';
  $('preview-img').src = '';
  $('upload-progress-fill').style.width = '0%';
}

async function uploadImage(blob, originalName) {
  const ext  = (originalName || 'image.jpg').split('.').pop().toLowerCase() || 'jpg';
  const path = `chat-images/${me.uid}/${Date.now()}.jpg`;
  const ref  = sRef(storage, path);
  const task = uploadBytesResumable(ref, blob, { contentType: 'image/jpeg' });
  return new Promise((resolve, reject) => {
    task.on('state_changed',
      snap => { $('upload-progress-fill').style.width = (snap.bytesTransferred / snap.totalBytes * 100) + '%'; },
      reject,
      async () => resolve(await getDownloadURL(task.snapshot.ref))
    );
  });
}

// ═══════════════════════════════════════════════════════════
//  LIGHTBOX
// ═══════════════════════════════════════════════════════════

function openLightbox(url) {
  $('lb-img').src = url;
  $('lightbox').style.display = 'flex';
  document.body.style.overflow = 'hidden';
}

$('lb-close').addEventListener('click', closeLightbox);
$('lb-bg').addEventListener('click', closeLightbox);
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeLightbox(); closeModal(); } });

function closeLightbox() {
  $('lightbox').style.display = 'none';
  $('lb-img').src = '';
  document.body.style.overflow = '';
}

// ═══════════════════════════════════════════════════════════
//  TYPING INDICATORS
// ═══════════════════════════════════════════════════════════

function getTypingRef() {
  if (!activeConvo || !me) return null;
  const base = activeConvo.type === 'room' ? doc(db, 'rooms', activeConvo.id) : doc(db, 'dms', activeConvo.id);
  return doc(base, 'typing', me.uid);
}

async function updateTypingIndicator() {
  const ref = getTypingRef(); if (!ref) return;
  try {
    await setDoc(ref, { uid: me.uid, username: me.username, ts: serverTimestamp() });
    clearTimeout(typingTimer);
    typingTimer = setTimeout(clearTypingState, 4000);
  } catch (_) {}
}

async function clearTypingState() {
  const ref = getTypingRef(); if (!ref) return;
  try { await setDoc(ref, { uid: me.uid, username: me.username, ts: null }); } catch (_) {}
}

function listenTyping() {
  if (unsubTyping) unsubTyping();
  if (!activeConvo) return;
  const base = activeConvo.type === 'room' ? doc(db, 'rooms', activeConvo.id) : doc(db, 'dms', activeConvo.id);
  unsubTyping = onSnapshot(collection(base, 'typing'), snap => {
    const now = Date.now();
    const who = snap.docs.map(d => d.data()).filter(d => d.uid !== me.uid && d.ts && (now - d.ts.toMillis()) < 5000);
    const el = $('typing-indicator');
    if (!who.length) { el.innerHTML = ''; return; }
    const names = who.map(w => `<strong>${escHtml(w.username)}</strong>`).join(', ');
    el.innerHTML = `${names} ${who.length > 1 ? 'are' : 'is'} typing <span class="typing-dots"><span></span><span></span><span></span></span>`;
  });
}

function stopTyping() {
  if (unsubTyping) { unsubTyping(); unsubTyping = null; }
  $('typing-indicator').innerHTML = '';
}

// ═══════════════════════════════════════════════════════════
//  NOTIFICATIONS
// ═══════════════════════════════════════════════════════════

function requestNotifPermission() {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}

function pushNotification(title, body, convo, isPing = false) {
  // Deduplicate
  const last = notifications[0];
  if (last && last.title === title && last.body === body && (Date.now() - new Date(last.time).getTime()) < 2000) return;

  notifications.unshift({ title, body, convo, time: new Date().toISOString(), unread: true, id: Date.now(), isPing });
  if (notifications.length > 60) notifications.pop();
  savePersistedNotifs();
  renderNotifPanel();
  updateNotifDot();
  updateTabTitle();

  // Shake the bell button
  const bellBtn = $('notif-toggle-btn');
  bellBtn.classList.remove('bell-shake');
  requestAnimationFrame(() => {
    requestAnimationFrame(() => bellBtn.classList.add('bell-shake'));
  });
  bellBtn.addEventListener('animationend', () => bellBtn.classList.remove('bell-shake'), { once: true });

  if (isPing) {
    playNotifBeep();
    showPingToast(title, body, convo);
  }

  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    const n = new Notification(title, { body, icon: '' });
    n.onclick = () => { window.focus(); openConvoFromNotification(convo); };
  }
}

function showPingToast(title, body, convo) {
  // Remove existing ping toast
  document.querySelector('.ping-toast')?.remove();
  const el = document.createElement('div');
  el.className = 'ping-toast';
  el.innerHTML = `
    <div class="ping-toast-icon">🔔</div>
    <div class="ping-toast-body">
      <div class="ping-toast-title">${escHtml(title)}</div>
      <div class="ping-toast-text">${escHtml(body.slice(0, 80))}</div>
    </div>
    <button class="ping-toast-close" title="Dismiss">✕</button>
  `;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('visible'));
  el.addEventListener('click', e => {
    if (!e.target.closest('.ping-toast-close')) {
      closeAllPopups();
      openConvoFromNotification(convo);
    }
    el.classList.remove('visible');
    setTimeout(() => el.remove(), 300);
  });
  const timer = setTimeout(() => {
    el.classList.remove('visible');
    setTimeout(() => el.remove(), 300);
  }, 5000);
  el.querySelector('.ping-toast-close').addEventListener('click', () => clearTimeout(timer));
}

let _tabTitleBase = document.title;
function updateTabTitle() {
  const unread = notifications.filter(n => n.unread).length;
  const base   = serverSettings.siteName || 'niskychat';
  document.title = unread > 0 ? `(${unread}) ${base}` : base;
}

function openConvoFromNotification(convo) {
  if (!convo) return;
  if (convo.type === 'room') openRoom(convo.id);
  else if (convo.type === 'group') openGroup(convo);
  else openDm({ uid: convo.otherId, username: convo.name, color: me.color });
}

function renderNotifPanel() {
  const list = $('notif-list');
  if (!notifications.length) { list.innerHTML = '<div class="notif-empty">You\'re all caught up 🎉</div>'; return; }
  list.innerHTML = notifications.map(n => `
    <div class="notif-item ${n.unread ? 'unread' : ''} ${n.isPing ? 'notif-ping' : ''}" data-id="${n.id}">
      <div class="notif-title">${n.isPing ? '🔔 ' : ''}${escHtml(n.title)}</div>
      <div class="notif-body">${escHtml(n.body)}</div>
      <div class="notif-time">${timeAgo(new Date(n.time))}</div>
    </div>`).join('');

  list.querySelectorAll('.notif-item').forEach(el => {
    el.addEventListener('click', () => {
      const notif = notifications.find(n => n.id === Number(el.dataset.id));
      if (notif?.convo) { closeAllPopups(); openConvoFromNotification(notif.convo); }
    });
  });
}

function updateNotifDot() {
  const dot = $('notif-dot');
  const bellBtn = $('notif-toggle-btn');
  const unreadPings = notifications.filter(n => n.unread && n.isPing).length;
  const unreadAll   = notifications.filter(n => n.unread).length;
  dot.style.display = unreadAll > 0 ? '' : 'none';
  dot.classList.toggle('notif-dot-ping', unreadPings > 0);
  dot.textContent = unreadAll > 9 ? '9+' : unreadAll > 0 ? String(unreadAll) : '';
  bellBtn.classList.toggle('has-unread', unreadAll > 0);
}

$('notif-clear-btn').addEventListener('click', () => {
  notifications = [];
  savePersistedNotifs();
  renderNotifPanel();
  updateNotifDot();
});

function timeAgo(date) {
  const s = Math.floor((Date.now() - date) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s/60) + 'm ago';
  if (s < 86400) return Math.floor(s/3600) + 'h ago';
  return date.toLocaleDateString();
}

// ═══════════════════════════════════════════════════════════
//  PRESENCE
// ═══════════════════════════════════════════════════════════

function startPresence() {
  presenceInt = setInterval(async () => {
    if (me) { try { await updateDoc(doc(db, 'users', me.uid), { online: true, lastSeen: serverTimestamp() }); } catch (_) {} }
  }, 30_000);
}

async function goOffline() {
  clearInterval(presenceInt);
  if (me) { try { await updateDoc(doc(db, 'users', me.uid), { online: false }); } catch (_) {} }
}

// ═══════════════════════════════════════════════════════════
//  GENERIC MODAL
// ═══════════════════════════════════════════════════════════

function showModal(title, bodyHtml, onOk, okLabel = 'Confirm') {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML    = bodyHtml;
  $('modal-foot').innerHTML    = `<button class="btn-ghost" id="modal-cancel-btn">Cancel</button><button class="btn-primary" id="modal-ok-btn">${okLabel}</button>`;
  $('modal-backdrop').style.display = 'flex';
  $('modal-cancel-btn').addEventListener('click', closeModal);
  $('modal-ok-btn').addEventListener('click', onOk);
  $('modal-x').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', e => { if (e.target === $('modal-backdrop')) closeModal(); });
}

function closeModal() { $('modal-backdrop').style.display = 'none'; }

// ═══════════════════════════════════════════════════════════
//  MOBILE SIDEBAR DRAWER
// ═══════════════════════════════════════════════════════════

function openSidebar() { $('sidebar').classList.add('open'); $('sidebar-overlay').classList.add('active'); document.body.style.overflow = 'hidden'; }
function closeSidebar() { $('sidebar').classList.remove('open'); $('sidebar-overlay').classList.remove('active'); document.body.style.overflow = ''; }

$('mobile-back-btn').addEventListener('click', openSidebar);
$('sidebar-overlay').addEventListener('click', closeSidebar);

(function () {
  let startX = 0, startY = 0;
  const chatArea = $('chat-area');
  chatArea.addEventListener('touchstart', e => { startX = e.touches[0].clientX; startY = e.touches[0].clientY; }, { passive: true });
  chatArea.addEventListener('touchend', e => {
    if (window.innerWidth > 640) return;
    const dx = e.changedTouches[0].clientX - startX, dy = Math.abs(e.changedTouches[0].clientY - startY);
    if (dx > 60 && dy < 60 && startX < 40) openSidebar();
  }, { passive: true });
})();

(function () {
  let startX = 0;
  $('sidebar').addEventListener('touchstart', e => { startX = e.touches[0].clientX; }, { passive: true });
  $('sidebar').addEventListener('touchend', e => {
    if (window.innerWidth > 640) return;
    if (e.changedTouches[0].clientX - startX < -60) closeSidebar();
  }, { passive: true });
})();

window.addEventListener('resize', () => { if (window.innerWidth > 640) closeSidebar(); });


// ═══════════════════════════════════════════════════════════
//  USERNAME CHANGE
// ═══════════════════════════════════════════════════════════

const USERNAME_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function getUsernameCooldownRemaining(userDoc) {
  // Admins bypass cooldown
  if (me.role === 'admin') return 0;
  const last = userDoc?.lastUsernameChange?.toMillis?.() || 0;
  if (!last) return 0;
  const remaining = (last + USERNAME_COOLDOWN_MS) - Date.now();
  return Math.max(0, remaining);
}

function formatCooldownTime(ms) {
  const days    = Math.floor(ms / 86400000);
  const hours   = Math.floor((ms % 86400000) / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  if (days > 0)    return `${days}d ${hours}h`;
  if (hours > 0)   return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

async function openRenameUserModal(uid, currentUsername, isSelf = false) {
  const isMine = uid === me.uid;
  const isAdmin = me.role === 'admin';

  // Fetch current user doc for cooldown check (only for own rename)
  let cooldownMs = 0;
  if (isMine && !isAdmin) {
    const snap = await getDoc(doc(db, 'users', uid));
    cooldownMs = getUsernameCooldownRemaining(snap.data());
  }

  if (cooldownMs > 0) {
    showModal('Cannot change username', `
      <div style="text-align:center;padding:12px 0">
        <div style="font-size:28px;margin-bottom:10px">⏳</div>
        <p style="color:var(--t2);font-size:14px;margin-bottom:8px">You changed your username recently.</p>
        <p style="color:var(--t1);font-size:15px;font-weight:600">Available again in <strong>${formatCooldownTime(cooldownMs)}</strong></p>
        <p style="color:var(--t3);font-size:12px;margin-top:8px">Usernames can only be changed once every 7 days.</p>
      </div>`, closeModal, 'OK');
    return;
  }

  const cooldownNote = isAdmin
    ? `<p style="font-size:11px;color:var(--amber);margin-top:6px">⚡ Admin override — no cooldown.</p>`
    : `<p style="font-size:11.5px;color:var(--t3);margin-top:8px">You can only change your username once every 7 days.</p>`;

  showModal(isMine ? 'Change your username' : `Rename @${currentUsername}`, `
    <div class="field-label">New username</div>
    <input class="modal-input" id="m-new-username" maxlength="24" value="${escAttr(currentUsername)}" autocomplete="off" spellcheck="false"/>
    <p style="font-size:11.5px;color:var(--t3);margin-top:8px">Letters, numbers, _ - . and spaces. 2–24 characters.</p>
    ${cooldownNote}`,
    async () => {
      const newName = $('m-new-username').value.trim();
      if (!newName) { $('m-new-username').focus(); return; }
      if (newName.length < 2)  { showToast('Username must be at least 2 characters', 'error'); return; }
      if (newName.length > 24) { showToast('Username too long (max 24)', 'error'); return; }
      if (!/^[a-zA-Z0-9_\-. ]+$/.test(newName)) { showToast('Only letters, numbers, _ - . allowed', 'error'); return; }
      if (newName === currentUsername) { closeModal(); return; }

      // Re-check cooldown at save time (race condition guard)
      if (isMine && !isAdmin) {
        const snap2 = await getDoc(doc(db, 'users', uid));
        const remaining = getUsernameCooldownRemaining(snap2.data());
        if (remaining > 0) {
          showToast(`Wait ${formatCooldownTime(remaining)} before changing again`, 'error');
          closeModal(); return;
        }
      }

      const taken = await getDocs(query(collection(db, 'users'), where('username', '==', newName)));
      if (!taken.empty) { showToast('Username already taken', 'error'); return; }

      const updateData = { username: newName };
      if (isMine && !isAdmin) updateData.lastUsernameChange = serverTimestamp();

      await updateDoc(doc(db, 'users', uid), updateData);

      if (isMine) {
        me.username = newName;
        $('strip-name').textContent = newName;
        $('popup-name').textContent = newName;
        if (!me.avatar) {
          $('strip-avatar').textContent = newName[0].toUpperCase();
          $('popup-avatar').innerHTML   = newName[0].toUpperCase();
        }
      }
      if (allUsers[uid]) allUsers[uid].username = newName;
      closeModal();
      showToast('Username updated', 'success');
      if (me.role === 'admin') await loadAdminUsers();
    }, 'Save');
  setTimeout(() => {
    const inp = $('m-new-username');
    if (inp) { inp.focus(); inp.select(); }
  }, 50);
}

// ═══════════════════════════════════════════════════════════
//  READ RECEIPTS
// ═══════════════════════════════════════════════════════════

function getReadColRef() {
  if (!activeConvo || !me) return null;
  const base = activeConvo.type === 'room'
    ? doc(db, 'rooms', activeConvo.id)
    : doc(db, 'dms',   activeConvo.id);
  return collection(base, 'read');
}

async function markRead() {
  const col = getReadColRef();
  if (!col) return;
  try {
    await setDoc(doc(col, me.uid), {
      uid:      me.uid,
      username: me.username,
      avatar:   me.avatar || null,
      color:    me.color,
      readAt:   serverTimestamp(),
    });
  } catch (_) {}
}

function listenReadReceipts() {
  if (unsubRead) { unsubRead(); unsubRead = null; }
  const col = getReadColRef();
  if (!col) return;
  unsubRead = onSnapshot(col, snap => {
    readReceipts = {};
    snap.docs.forEach(d => {
      const data = d.data();
      if (data.uid !== me.uid) readReceipts[data.uid] = data;
    });
    // Re-render receipts without rebuilding whole message list
    const wrap = $('messages-wrap');
    if (wrap) renderReadReceipts(wrap);
  });
}

function renderReadReceipts(wrap) {
  // Remove existing receipt bar
  wrap.querySelector('.read-receipts-bar')?.remove();

  const readers = Object.values(readReceipts);
  if (!readers.length) return;

  // Find last visible message row to attach receipts under
  const allRows = wrap.querySelectorAll('.msg-group, .msg-cont');
  if (!allRows.length) return;
  const lastRow = allRows[allRows.length - 1];

  const bar = document.createElement('div');
  bar.className = 'read-receipts-bar';

  const avatars = readers.slice(0, 8).map(r => {
    if (r.avatar) {
      return `<img class="receipt-av" src="${escAttr(r.avatar)}" title="${escAttr(r.username)} read this" style="border-color:${r.color}"/>`;
    }
    return `<div class="receipt-av receipt-av-letter" style="background:${r.color}33;color:${r.color};border-color:${r.color}" title="${escAttr(r.username)} read this">${(r.username||'?')[0].toUpperCase()}</div>`;
  }).join('');

  const label = readers.length === 1 ? `${readers[0].username} read this`
    : readers.length <= 3 ? readers.map(r => r.username).join(', ') + ' read this'
    : `${readers.slice(0,2).map(r=>r.username).join(', ')} +${readers.length-2} read this`;

  bar.innerHTML = `
    <div class="receipt-avatars">${avatars}</div>
    <span class="receipt-label">${escHtml(label)}</span>`;

  lastRow.after(bar);
}


// ═══════════════════════════════════════════════════════════
//  UPDATE POPUP
//  Admin sets updateVersion + updateTitle + updateBody in settings.
//  Users see the popup once per version (stored in localStorage).
//  Users can dismiss "forever" (until next version bump).
// ═══════════════════════════════════════════════════════════

const UPDATE_SEEN_KEY = 'niskychat_update_seen_v';

function checkAndShowUpdatePopup(settings) {
  const version = settings.updateVersion;
  if (!version || !settings.updateTitle) return;

  const seenKey = UPDATE_SEEN_KEY + version;
  const alreadySeen = localStorage.getItem(seenKey) === '1';
  if (alreadySeen) return;

  const body    = settings.updateBody    || '';
  const btnText = settings.updateBtnText || 'Got it';

  const overlay = document.createElement('div');
  overlay.id = 'update-popup-overlay';
  overlay.innerHTML = `
    <div id="update-popup-card">
      <div id="update-popup-badge">✦ Update</div>
      <h2 id="update-popup-title">${escHtml(settings.updateTitle)}</h2>
      <div id="update-popup-body">${escHtml(body).replace(/\n/g,'<br/>')}</div>
      <div id="update-popup-actions">
        <button id="update-popup-dismiss">${escHtml(btnText)}</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  // Animate in
  requestAnimationFrame(() => overlay.classList.add('visible'));

  document.getElementById('update-popup-dismiss').addEventListener('click', () => {
    localStorage.setItem(seenKey, '1');
    overlay.classList.remove('visible');
    setTimeout(() => overlay.remove(), 300);
  });
}


// ═══════════════════════════════════════════════════════════
//  @MENTION DROPDOWN (Discord-style)
// ═══════════════════════════════════════════════════════════

function getMentionableUsers() {
  if (!activeConvo) return [];
  if (activeConvo.type === 'room') {
    // All non-banned users in this server
    return Object.values(allUsers).filter(u => u.uid !== me.uid && !u.banned)
      .sort((a,b) => (b.online ? 1:0) - (a.online ? 1:0) || a.username.localeCompare(b.username));
  }
  if (activeConvo.type === 'group') {
    const parts = new Set(activeConvo.participants || []);
    return Object.values(allUsers).filter(u => u.uid !== me.uid && parts.has(u.uid))
      .sort((a,b) => (b.online ? 1:0) - (a.online ? 1:0) || a.username.localeCompare(b.username));
  }
  // DM — just the other person
  if (activeConvo.otherId) {
    const u = allUsers[activeConvo.otherId];
    return u ? [u] : [];
  }
  return [];
}

function handleMentionInput() {
  const val = msgInput.value;
  const pos = msgInput.selectionStart;
  // Find the @ before the cursor
  const textBefore = val.slice(0, pos);
  const match = textBefore.match(/@([a-zA-Z0-9_\-. ]*)$/);
  if (match) {
    mentionQuery = match[1].toLowerCase();
    mentionIndex = 0;
    renderMentionDrop();
  } else {
    closeMentionDrop();
  }
}

function renderMentionDrop() {
  let drop = $('mention-dropdown');
  if (!drop) {
    drop = document.createElement('div');
    drop.id = 'mention-dropdown';
    drop.className = 'mention-dropdown';
    document.querySelector('.input-wrap')?.appendChild(drop);
  }

  const all = getMentionableUsers();
  const matches = mentionQuery
    ? all.filter(u => u.username.toLowerCase().includes(mentionQuery))
    : all;

  if (!matches.length) { closeMentionDrop(); return; }

  // Cap at 8 results
  const shown = matches.slice(0, 8);
  mentionDropOpen = true;

  drop.innerHTML = `
    <div class="mention-drop-header">Members — select or keep typing</div>
    ${shown.map((u, i) => {
      const avHtml = u.avatar
        ? `<img src="${escAttr(u.avatar)}" class="mention-av-img"/>`
        : `<div class="mention-av" style="background:${u.color}33;color:${u.color}">${u.username[0].toUpperCase()}</div>`;
      return `<div class="mention-drop-item${i === mentionIndex ? ' active' : ''}" data-username="${escAttr(u.username)}">
        ${avHtml}
        <span class="mention-item-name">${escHtml(u.username)}</span>
        ${u.online ? '<span class="mention-online-dot"></span>' : '<span class="mention-offline-label">offline</span>'}
        ${u.role === 'admin' ? '<span class="role-pill role-admin" style="font-size:9px">Creator</span>' : u.role === 'mod' ? '<span class="role-pill role-mod" style="font-size:9px">Mod</span>' : ''}
      </div>`;
    }).join('')}
  `;

  drop.querySelectorAll('.mention-drop-item').forEach((el, i) => {
    el.addEventListener('mouseenter', () => {
      mentionIndex = i;
      drop.querySelectorAll('.mention-drop-item').forEach((x, j) => x.classList.toggle('active', j === i));
    });
    el.addEventListener('click', () => insertMention(el.dataset.username));
  });

  drop.style.display = '';
}

function insertMention(username) {
  const val = msgInput.value;
  const pos = msgInput.selectionStart;
  const textBefore = val.slice(0, pos);
  // Replace the @query with @username
  const newBefore = textBefore.replace(/@([a-zA-Z0-9_\-. ]*)$/, `@${username} `);
  msgInput.value = newBefore + val.slice(pos);
  msgInput.selectionStart = msgInput.selectionEnd = newBefore.length;
  msgInput.focus();
  closeMentionDrop();
  autoResize();
}

function closeMentionDrop() {
  mentionDropOpen = false;
  mentionQuery = '';
  mentionIndex = 0;
  const drop = $('mention-dropdown');
  if (drop) drop.style.display = 'none';
}

// ═══════════════════════════════════════════════════════════
//  HELPERS
// ═══════════════════════════════════════════════════════════

function refreshActive() {
  document.querySelectorAll('.ch-row').forEach(el =>
    el.classList.toggle('active',
      (activeConvo?.type === 'room'  && el.dataset.room  === activeConvo?.id) ||
      (activeConvo?.type === 'group' && el.dataset.convo === activeConvo?.id)));
  document.querySelectorAll('.dm-row').forEach(el =>
    el.classList.toggle('active', activeConvo?.type === 'dm' && el.dataset.convo === activeConvo?.id));
}

function escHtml(str) {
  return String(str||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function escAttr(str) { return escHtml(str); }

let _toastTimer;
function showToast(msg, type = '') {
  clearTimeout(_toastTimer);
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div');
  t.className = `toast ${type}`; t.textContent = msg;
  document.body.appendChild(t);
  _toastTimer = setTimeout(() => t.remove(), 4000);
}
