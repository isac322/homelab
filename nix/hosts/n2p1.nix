{ ... }: {
  homelab.emmcIoScheduler = true;
  homelab.disabledServices = [
    "ModemManager.service"
    "odroid-alsa.service"
  ];
}
