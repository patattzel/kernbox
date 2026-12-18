import DefaultTheme from "vitepress/theme";
import DemoVideo from "./DemoVideo.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  enhanceApp({ app }: { app: { component: (name: string, comp: unknown) => void } }) {
    app.component("DemoVideo", DemoVideo);
  }
};
