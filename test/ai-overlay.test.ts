// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { installAiOverlayHider } from "../src/browser/db-ui.js";
import { AI_OVERLAY } from "../src/browser/selectors.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("installAiOverlayHider", () => {
  it("hides Atlassian Intelligence popups but not the controls the automation uses", async () => {
    document.body.innerHTML = '<div class="atlaskit-portal-container"></div>';
    installAiOverlayHider(AI_OVERLAY);
    const container = document.querySelector(".atlaskit-portal-container")!;
    const add = (html: string, cls = "atlaskit-portal") => {
      const d = document.createElement("div");
      if (cls) d.className = cls;
      d.innerHTML = html;
      container.appendChild(d);
      return d;
    };
    const popup = add("<span>Atlassian Intelligence (AI)</span><button>OK</button>");
    const menu = add('<div role="menu"><div role="menuitem">Delete</div><span>Atlassian Intelligence</span></div>');
    const tooltip = add("<div>tooltip</div>");
    const direct = add("<span>Atlassian Intelligence (AI)</span>", "");
    await tick();
    expect([popup, menu, tooltip, direct].map((e) => e.style.display)).toEqual(["none", "", "", "none"]);

    // Reused for a control the automation needs: shown again.
    popup.insertAdjacentHTML("beforeend", '<input aria-label="Field name">');
    await tick();
    expect(popup.style.display).toBe("");
    expect(popup.hasAttribute("data-n2c-hidden")).toBe(false);
  });
});
