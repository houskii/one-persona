import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./styles/dashboard.css";
import "./components.css";
import "./styles/v2-bridge.css";
import { App } from "./App";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
