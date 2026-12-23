#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/utsname.h>
#include <sys/sysinfo.h>

typedef struct {
    char os[128];
    char hostname[128];
    char kernel[128];
    char arch[64];
    unsigned long uptime;
    unsigned long total_ram;
    unsigned long free_ram;
} mfetch_info;

int mfetch(mfetch_info *info)
{
    if (!info)
        return -1;

    memset(info, 0, sizeof(*info));

    struct utsname u;
    struct sysinfo s;

    if (uname(&u) || sysinfo(&s))
        return -1;

    snprintf(info->kernel, sizeof(info->kernel), "%s", u.release);
    snprintf(info->arch, sizeof(info->arch), "%s", u.machine);

    gethostname(info->hostname, sizeof(info->hostname) - 1);

    FILE *f = fopen("/etc/os-release", "r");
    if (f) {
        char line[256];

        while (fgets(line, sizeof(line), f)) {
            if (!strncmp(line, "PRETTY_NAME=", 12)) {
                char *p = line + 12;
                p[strcspn(p, "\n")] = 0;

                size_t len = strlen(p);
                if (len >= 2 && p[0] == '"' && p[len-1] == '"') {
                    p[len-1] = 0;
                    p++;
                }

                snprintf(info->os, sizeof(info->os), "%s", p);
                break;
            }
        }
        fclose(f);
    }

    if (!info->os[0])
        strcpy(info->os, "Linux");

    info->uptime = s.uptime;
    info->total_ram = s.totalram * s.mem_unit;
    info->free_ram = s.freeram * s.mem_unit;

    return 0;
}

void mfetch_print(const mfetch_info *info)
{
    if (!info)
        return;

    printf("=== System Information ===\n");
    printf("OS:      %s\n", info->os);
    printf("Host:    %s\n", info->hostname);
    printf("Kernel:  %s\n", info->kernel);
    printf("Arch:    %s\n", info->arch);
    printf("Uptime:  %lu seconds\n", info->uptime);
    printf("Memory:  %lu / %lu MiB free\n",
           info->free_ram / 1048576,
           info->total_ram / 1048576);
    printf("==========================\n");
}

int main(void)
{
    mfetch_info info;

    if (mfetch(&info))
        return 1;

    mfetch_print(&info);
    return 0;
}