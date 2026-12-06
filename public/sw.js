self.addEventListener("install", () => {
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener("notificationclick", (event) => {
    const action = event.action || "focus";
    const data = event.notification.data || {};
    event.notification.close();

    event.waitUntil(
        (async () => {
            const allClients = await self.clients.matchAll({
                type: "window",
                includeUncontrolled: true
            });

            let targetClient = allClients.find((c) => "focus" in c) || allClients[0];
            if (targetClient && "focus" in targetClient) {
                try {
                    await targetClient.focus();
                } catch {
                    // ignore focus failure
                }
            } else if (self.clients.openWindow) {
                targetClient = await self.clients.openWindow("/");
            }

            const message = {
                type: "PARTYLINE_CALL_NOTIFICATION_ACTION",
                action,
                callSid: data.callSid || null
            };

            if (allClients.length > 0) {
                for (const client of allClients) {
                    client.postMessage(message);
                }
            } else if (targetClient) {
                targetClient.postMessage(message);
            }
        })()
    );
});
