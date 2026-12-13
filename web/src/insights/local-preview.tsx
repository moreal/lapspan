import { render } from "solid-js/web";
import "../styles.css";
import { InsightsPreview } from "./preview";

const app = document.getElementById("app");
if (app) render(() => <InsightsPreview showTheme />, app);
