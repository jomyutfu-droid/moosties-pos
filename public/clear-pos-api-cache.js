/* global self, caches */
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.delete('supabase-api'))
})
