import { mount } from "svelte";
import App from "./App.svelte";
import * as m from "./paraglide/messages.js";
import { getLocale } from "./paraglide/runtime.js";
import "./styles.css";

document.documentElement.lang = getLocale();
document.title = m.app_title();

const target = document.getElementById("root");
if (target) {
  mount(App, { target });
}
