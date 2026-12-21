#include <signal.h>
#include <sys/prctl.h>
#include <unistd.h>

namespace node { int Start(int argc, char **argv); }

int main(int argc, char **argv) {
    // A killed Android process must not leave an unattended local agent running.
    auto parent = getppid();
    if (parent <= 1 || prctl(PR_SET_PDEATHSIG, SIGKILL) || parent != getppid()) return 1;
    return node::Start(argc, argv);
}
