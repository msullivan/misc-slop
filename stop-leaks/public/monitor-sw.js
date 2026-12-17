// Only here because Chrome on Android shows notifications from service workers
// and nowhere else. Other browsers do without it. It does not touch requests.

addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const { url } = event.notification.data;
    const pages = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = pages.find((p) => p.url === url);
    return page ? page.focus() : clients.openWindow(url);
  })());
});
