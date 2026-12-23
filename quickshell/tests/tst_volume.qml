import QtQuick
import QtTest
import "../nemesis-shell"

TestCase {
    name: "Volume"
    when: windowShown
    visible: true
    width: 160
    height: 25

    QtObject {
        id: output

        property real volume: 0.98
        property bool muted: false
    }

    VolumeControl {
        id: bar

        height: 25
        audio: output
    }

    function test_controls() {
        mouseClick(bar, bar.width - 10, 12);
        compare(output.volume, 1);
        mouseClick(bar, bar.width / 2, 12);
        verify(output.muted);
        mouseWheel(bar, 10, 12, 0, -120);
        compare(output.volume, 0.95);
        verify(output.muted);
        output.volume = 0.02;
        mouseClick(bar, 10, 12);
        compare(output.volume, 0);
        bar.audio = null;
        verify(!bar.enabled);
        mouseClick(bar, bar.width - 10, 12);
        compare(output.volume, 0);
    }
}
