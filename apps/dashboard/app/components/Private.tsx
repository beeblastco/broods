"use client";

import { useStreamerMode } from "@/app/hooks/useStreamerMode";
import { type ReactNode, useState } from "react";

/**
 * Wraps a person's name, email or account address. Streamer mode blurs it until it is clicked.
 * Inside another control, put `data-private=""` on the element instead: blurred, never revealed.
 */
export function Private({
  children,
}: {
  children: ReactNode;
}): React.JSX.Element {
  const [streaming] = useStreamerMode();
  if (!streaming) return <span data-private="">{children}</span>;

  return <Blurred>{children}</Blurred>;
}

// Unmounts when streamer mode turns off, so a value clicked open is blurred again next time.
function Blurred({ children }: { children: ReactNode }): React.JSX.Element {
  const [shown, setShown] = useState(false);

  return (
    <button
      type="button"
      data-private=""
      data-shown={shown ? "" : undefined}
      title={shown ? undefined : "Click to show"}
      className="cursor-pointer text-left"
      onClick={(event): void => {
        event.stopPropagation();
        setShown(!shown);
      }}
    >
      {children}
    </button>
  );
}
