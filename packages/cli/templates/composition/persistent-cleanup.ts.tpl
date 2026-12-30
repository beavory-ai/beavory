  try {
    await controller.dispose();
  } finally {
    await close();
  }
