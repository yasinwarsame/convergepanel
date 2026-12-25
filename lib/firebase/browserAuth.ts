/**
 * Firebase Auth for the browser: `getAuth(app)` without the library's helper for
 * pop-up and redirect sign-in, which this app does not offer.
 *
 * With that helper, the library asks for a script from apis.google.com at start-up,
 * and waits for it before it says who is signed in, if the user agent looks like
 * Safari, iOS or a mobile browser. (Seen in Playwright's WebKit and with mobile user
 * agents; not checked in real Safari or on phones.) The app has e-mail and password
 * sign-in only, and its own security policy (`frame-src`) does not allow the hidden
 * frame that the script opens.
 *
 * - The storages and their order are those of `getAuth()`. They decide where a
 *   saved account is found, so a change here could sign people out.
 * - `getAuth()` also reads `__FIREBASE_DEFAULTS__` (emulator address, cookie
 *   exchange). This app does not use it, so it is not read here.
 * - To add a pop-up or redirect sign-in, pass `browserPopupRedirectResolver` to
 *   that one call (`signInWithPopup(auth, provider, resolver)`). A redirect
 *   sign-in also needs it when the page loads again.
 *
 * `__tests__/browserAuth.spec.ts` compares this with the installed library.
 */

import type { FirebaseApp } from "firebase/app";
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth,
  type Auth,
} from "firebase/auth";

export function createBrowserAuth(app: FirebaseApp): Auth {
  if (typeof window === "undefined") return getAuth(app); // server rendering, builds
  try {
    return initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence] });
  } catch (error) {
    // This page has an instance already that was created in another way.
    if ((error as { code?: unknown }).code === "auth/already-initialized") return getAuth(app);
    throw error;
  }
}
