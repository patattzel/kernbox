import { h } from "vue";
import DefaultTheme from "vitepress/theme";
import DemoTabs from "./DemoTabs.vue";
import DemoVideo from "./DemoVideo.vue";
import ImageLightbox from "./ImageLightbox.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      "layout-bottom": () => h(ImageLightbox)
    });
  },
  enhanceApp({ app }: { app: { component: (name: string, comp: unknown) => void } }) {
    app.component("DemoVideo", DemoVideo);
    app.component("DemoTabs", DemoTabs);
  }
};
