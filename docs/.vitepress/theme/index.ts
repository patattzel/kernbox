import { h } from "vue";
import DefaultTheme from "vitepress/theme";
import DemoTabs from "./DemoTabs.vue";
import DemoVideo from "./DemoVideo.vue";
import ImageLightbox from "./ImageLightbox.vue";
import introVideo from "../../showcase-intro.mp4";
import introPoster from "../../showcase-intro.webp";
import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      "home-hero-image": () => h(DemoVideo, {
        id: "overview",
        src: introVideo,
        poster: introPoster,
        square: true,
        duration: "0:20"
      }),
      "layout-bottom": () => h(ImageLightbox)
    });
  },
  enhanceApp({ app }: { app: { component: (name: string, comp: unknown) => void } }) {
    app.component("DemoVideo", DemoVideo);
    app.component("DemoTabs", DemoTabs);
  }
};
