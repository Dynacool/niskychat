// ─────────────────────────────────────────────────────────────
//  firebase-config.js
//  Fill in your Firebase project details below.
//
//  SETUP CHECKLIST:
//  1. firebase.google.com → create project → </> web app → copy config
//  2. Authentication → Sign-in method → Email/Password → Enable
//  3. Firestore Database → Create database (start in test mode)
//  4. Storage → Get started (start in test mode)
//  5. Replace firestore.rules & storage.rules with the included files
//  6. Set ADMIN_USERNAME below — the FIRST person to register with
//     that username automatically becomes admin (owner of the server)
// ─────────────────────────────────────────────────────────────

// Your web app's Firebase configuration
// For Firebase JS SDK v7.20.0 and later, measurementId is optional
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyBr2ucaDy1PheYudf-dNiD3-0hNoXI96sc",
  authDomain: "chat-app-5ac1d.firebaseapp.com",
  projectId: "chat-app-5ac1d",
  storageBucket: "chat-app-5ac1d.firebasestorage.app",
  messagingSenderId: "175573994370",
  appId: "1:175573994370:web:c9e0b0b596085f1d0ddd9b"
};  

// The username that gets auto-promoted to admin on first registration.
// Change this to whatever username you plan to register with.
export const ADMIN_USERNAME = "faizan";

export const DEFAULT_ROOMS = ["general", "random", "announcements"];
