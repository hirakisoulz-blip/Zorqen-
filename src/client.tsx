import "./styles.css";
import { ClerkProvider } from "@clerk/react";
import { createRoot } from "react-dom/client";
import App from "./app";

// Start with Zorqen's dark brand palette, while respecting a saved light-mode choice.
const initialMode = (() => {
  try {
    return localStorage.getItem("theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
})();
document.documentElement.setAttribute("data-mode", initialMode);
document.documentElement.style.colorScheme = initialMode;

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;

const root = createRoot(document.getElementById("root")!);

if (!PUBLISHABLE_KEY) {
  // Keep the build working without keys, and say exactly what is missing.
  root.render(
    <div
      style={{
        fontFamily: "system-ui, sans-serif",
        padding: "2rem",
        lineHeight: 1.6
      }}
    >
      <h1>Zorqen setup needed</h1>
      <p>
        Set <code>VITE_CLERK_PUBLISHABLE_KEY</code> in <code>.env.local</code>,
        then restart the dev server. See <code>README.md</code> for the full
        setup.
      </p>
    </div>
  );
} else {
  root.render(
    <ClerkProvider publishableKey={PUBLISHABLE_KEY}>
      <App />
    </ClerkProvider>
  );
}
