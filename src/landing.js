import "./landing.css";

const link = new URL(location.href);
if (link.searchParams.has("market")) {
  const app = new URL(import.meta.env.BASE_URL + "app/", link);
  app.search = link.search;
  app.hash = link.hash;
  location.replace(app);
}
