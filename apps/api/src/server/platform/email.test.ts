import { describe, expect, it } from "vitest";

import { escapeHtml } from "./email";

describe("escapeHtml", () => {
  it("escapes all five HTML special characters", () => {
    expect(escapeHtml(`& < > " '`)).toBe("&amp; &lt; &gt; &quot; &#39;");
  });

  it("returns empty strings and plain text unchanged", () => {
    expect(escapeHtml("")).toBe("");
    expect(escapeHtml("Plain text 123")).toBe("Plain text 123");
  });

  it("escapes repeated entities and does not double-escape generated ampersands", () => {
    expect(escapeHtml(`<<""''&&>>`)).toBe("&lt;&lt;&quot;&quot;&#39;&#39;&amp;&amp;&gt;&gt;");
    expect(escapeHtml(`<a href="https://example.com/?a=1&b='2'">`)).toBe(
      "&lt;a href=&quot;https://example.com/?a=1&amp;b=&#39;2&#39;&quot;&gt;",
    );
  });
});
