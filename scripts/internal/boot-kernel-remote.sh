# shellcheck shell=bash
#
# scripts/internal/boot-kernel-remote.sh -- whether the host would start from a
# kernel, finishing that kernel's setup when the package manager did not.
#
# Sent on the ssh stream behind scripts/lib/closing-report-remote.sh and ahead
# of a remote half that chooses the boot kernel or reboots the host. Defines
# functions and runs nothing.
#
# Why it exists: a kernel package sets its kernel up in a scriptlet, and rpm
# counts the package installed when that scriptlet fails. The boot entry is
# written before the initramfs it names, so a host left there looks ready and
# does not come back from its next reboot.

# boot_kernel_ready <kernel image path>
# 0 when the kernel has its initramfs, running the kernel's own setup once when
# it has not. Otherwise marks the error and returns 1.
boot_kernel_ready() {
  local image="$1" version initramfs
  version="${image##*/vmlinuz-}"
  initramfs="${image%/*}/initramfs-${version}.img"
  [[ -s "$initramfs" ]] && return 0
  echo "== Setting up the kernel ${version}, which has no initramfs"
  crr_run "set up the kernel ${version}" -- \
    kernel-install add "$version" "/lib/modules/${version}/vmlinuz" || return 1
  [[ -s "$initramfs" ]] && return 0
  crr_error "the kernel ${version} has no initramfs after its setup ran again, so the host would not start from it"
  return 1
}
