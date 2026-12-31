// GitHub Pages can serve the site over plain http. Move visitors to https, but only
// after an image has really loaded over https, so a missing certificate cannot
// lock anyone out. "Enforce HTTPS" in the hosting settings remains the real fix.
(() => {
  if (location.protocol !== "http:" || !/^(www\.)?taxtli\.ch$/.test(location.hostname)) return;
  const probe = new Image();
  probe.onload = () => location.replace("https://" + location.host + location.pathname + location.search + location.hash);
  probe.src = "https://" + location.host + "/favicon.ico?https";
})();
