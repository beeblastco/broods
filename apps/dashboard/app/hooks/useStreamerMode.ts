import { STREAMER_ATTRIBUTE, STREAMER_COOKIE } from "@/app/lib/streamerMode";
import { useSyncExternalStore } from "react";

const CHANGE_EVENT = "broods-streamer-change";
const YEAR_SECONDS = 31_536_000;

/** Whether this browser blurs people's details and revealed content, and its switch. */
export function useStreamerMode(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, isOn, isOffOnServer);

  return [on, setStreamerMode];
}

function isOffOnServer(): boolean {
  return false;
}

function isOn(): boolean {
  return document.documentElement.hasAttribute(STREAMER_ATTRIBUTE);
}

function setStreamerMode(on: boolean): void {
  document.cookie = `${STREAMER_COOKIE}=1; path=/; samesite=lax; max-age=${on ? YEAR_SECONDS : 0}`;
  document.documentElement.toggleAttribute(STREAMER_ATTRIBUTE, on);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onChange);

  return (): void => window.removeEventListener(CHANGE_EVENT, onChange);
}
