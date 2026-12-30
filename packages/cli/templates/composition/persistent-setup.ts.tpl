const { createStorage } = await import("./storage.js");
const { storage, close } = createStorage();
const controller = createMainController({ agent, storage });
