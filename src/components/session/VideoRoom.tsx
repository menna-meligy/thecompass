"use client";

/** The call itself: an embedded Jitsi room. Camera/mic permissions are granted to the frame only. */
export default function VideoRoom({ domain, room, name }: { domain: string; room: string; name: string }) {
  const hash = `#userInfo.displayName=${encodeURIComponent(JSON.stringify(name))}&config.disableDeepLinking=true`;
  return (
    <iframe
      title="Session video call"
      src={`https://${domain}/${room}${hash}`}
      allow="camera; microphone; display-capture; autoplay; clipboard-write; fullscreen"
      className="h-[70vh] min-h-[420px] w-full rounded-xl border border-white/10 bg-black"
    />
  );
}
