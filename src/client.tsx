import "./styles.css";
import { ClerkProvider } from "@clerk/react";
import { createRoot } from "react-dom/client";
import App from "./app";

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
