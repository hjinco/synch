import type { ComponentProps } from "react";
import { Link, useRouter } from "@tanstack/react-router";

/** Standalone stories render ordinary anchors. App routes keep their layout mounted. */
export function AppLink({
  href,
  children,
  ...props
}: ComponentProps<"a"> & { href: string }) {
  const router = useRouter({ warn: false });
  const url = new URL(href, location.origin);
  if (router && url.origin === location.origin) {
    return (
      <Link
        {...props}
        to={url.pathname}
        search={Object.fromEntries(url.searchParams)}
      >
        {children}
      </Link>
    );
  }
  return (
    <a {...props} href={href}>
      {children}
    </a>
  );
}
