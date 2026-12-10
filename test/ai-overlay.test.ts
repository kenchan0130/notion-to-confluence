// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { AI_OVERLAY_SCRIPT } from "../src/browser/db-ui.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("AI_OVERLAY_SCRIPT", () => {
  it("hides Atlassian Intelligence popups but not the controls the automation uses", async () => {
    document.body.innerHTML = '<div class="atlaskit-portal-container"></div>';
    // As the page runs it: a script string, with nothing from the bundler around it.
    window.eval(AI_OVERLAY_SCRIPT);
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

  it("is self-contained (no bundler helpers such as __name)", () => {
    expect(AI_OVERLAY_SCRIPT).not.toMatch(/__name|__defProp|require\(|import /);
    expect(() => new Function(AI_OVERLAY_SCRIPT)).not.toThrow();
  });
});
