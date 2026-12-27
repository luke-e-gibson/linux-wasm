FROM archlinux:latest
RUN pacman -Syu --noconfirm fastfetch lua && rm -rf /var/cache/pacman/pkg/*