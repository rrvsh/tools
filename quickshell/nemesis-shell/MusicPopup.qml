pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Quickshell
import Quickshell.Services.Mpris

PopupWindow {
    id: root

    required property var player

    signal dismissRequested

    implicitWidth: 420
    implicitHeight: 350
    color: "transparent"
    grabFocus: true

    function formatTime(seconds) {
        if (!Number.isFinite(seconds) || seconds < 0)
            return "0:00";
        const wholeSeconds = Math.floor(seconds);
        const minutes = Math.floor(wholeSeconds / 60);
        const remainder = wholeSeconds % 60;
        return `${minutes}:${remainder.toString().padStart(2, "0")}`;
    }

    function cycleLoopState() {
        if (!root.player?.loopSupported)
            return;
        if (root.player.loopState === MprisLoopState.None)
            root.player.loopState = MprisLoopState.Track;
        else if (root.player.loopState === MprisLoopState.Track)
            root.player.loopState = MprisLoopState.Playlist;
        else
            root.player.loopState = MprisLoopState.None;
    }

    function loopLabel() {
        if (root.player?.loopState === MprisLoopState.Track)
            return "Repeat one";
        if (root.player?.loopState === MprisLoopState.Playlist)
            return "Repeat all";
        return "Repeat off";
    }

    onClosed: root.dismissRequested()

    Timer {
        interval: 1000
        running: root.visible && root.player?.playbackState === MprisPlaybackState.Playing
        repeat: true
        onTriggered: root.player?.positionChanged()
    }

    Shortcut {
        sequence: "Escape"
        enabled: root.visible
        onActivated: root.dismissRequested()
    }

    Rectangle {
        anchors.fill: parent
        radius: 14
        color: "#000000"
        border.color: "#ffffff"
        border.width: 1

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 16
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 14

                Rectangle {
                    Layout.preferredWidth: 112
                    Layout.preferredHeight: 112
                    radius: 10
                    color: "#181818"
                    border.color: "#555555"
                    border.width: 1
                    clip: true

                    Text {
                        anchors.centerIn: parent
                        text: "♫"
                        color: "#ffffff"
                        font.pixelSize: 42
                    }

                    Image {
                        anchors.fill: parent
                        source: root.player?.trackArtUrl ?? ""
                        fillMode: Image.PreserveAspectCrop
                        asynchronous: true
                        visible: status === Image.Ready
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.alignment: Qt.AlignVCenter
                    spacing: 5

                    Text {
                        Layout.fillWidth: true
                        text: root.player?.trackTitle || "Nothing playing"
                        color: "#ffffff"
                        elide: Text.ElideRight
                        font.family: "Monocraft"
                        font.pixelSize: 17
                        font.weight: Font.Bold
                    }

                    Text {
                        Layout.fillWidth: true
                        text: root.player?.trackArtist || "MPD"
                        color: "#cccccc"
                        elide: Text.ElideRight
                        font.family: "Monocraft"
                        font.pixelSize: 13
                    }

                    Text {
                        Layout.fillWidth: true
                        text: root.player?.trackAlbum || "Library ready"
                        color: "#888888"
                        elide: Text.ElideRight
                        font.family: "Monocraft"
                        font.pixelSize: 12
                    }

                    Text {
                        Layout.fillWidth: true
                        text: MprisPlaybackState.toString(root.player?.playbackState ?? MprisPlaybackState.Stopped)
                        color: "#888888"
                        font.family: "Monocraft"
                        font.pixelSize: 11
                    }
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 1

                Slider {
                    id: progressSlider

                    Layout.fillWidth: true
                    Layout.preferredHeight: 22
                    from: 0
                    to: Math.max(root.player?.length ?? 0, 1)
                    value: root.player?.position ?? 0
                    enabled: root.player?.canSeek === true && root.player?.lengthSupported === true
                    onMoved: root.player.position = value

                    background: Rectangle {
                        x: progressSlider.leftPadding
                        y: progressSlider.topPadding + progressSlider.availableHeight / 2 - height / 2
                        width: progressSlider.availableWidth
                        height: 4
                        radius: 2
                        color: "#444444"

                        Rectangle {
                            width: progressSlider.visualPosition * parent.width
                            height: parent.height
                            radius: parent.radius
                            color: "#ffffff"
                        }
                    }

                    handle: Rectangle {
                        x: progressSlider.leftPadding + progressSlider.visualPosition * (progressSlider.availableWidth - width)
                        y: progressSlider.topPadding + progressSlider.availableHeight / 2 - height / 2
                        implicitWidth: 12
                        implicitHeight: 12
                        radius: 6
                        color: progressSlider.enabled ? "#ffffff" : "#777777"
                    }
                }

                RowLayout {
                    Layout.fillWidth: true

                    Text {
                        text: root.formatTime(root.player?.position ?? 0)
                        color: "#aaaaaa"
                        font.family: "Monocraft"
                        font.pixelSize: 10
                    }

                    Item {
                        Layout.fillWidth: true
                    }

                    Text {
                        text: root.formatTime(root.player?.length ?? 0)
                        color: "#aaaaaa"
                        font.family: "Monocraft"
                        font.pixelSize: 10
                    }
                }
            }

            RowLayout {
                Layout.alignment: Qt.AlignHCenter
                spacing: 8

                MusicButton {
                    label: "|<"
                    enabled: root.player?.canGoPrevious === true
                    onClicked: root.player.previous()
                }

                MusicButton {
                    label: root.player?.playbackState === MprisPlaybackState.Playing ? "Pause" : "Play"
                    enabled: root.player?.canTogglePlaying === true
                    primary: true
                    onClicked: root.player.togglePlaying()
                }

                MusicButton {
                    label: ">|"
                    enabled: root.player?.canGoNext === true
                    onClicked: root.player.next()
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                Text {
                    text: "Volume"
                    color: "#cccccc"
                    font.family: "Monocraft"
                    font.pixelSize: 11
                }

                Slider {
                    id: volumeSlider

                    Layout.fillWidth: true
                    Layout.preferredHeight: 22
                    from: 0
                    to: 1
                    value: root.player?.volume ?? 0
                    enabled: root.player?.volumeSupported === true
                    onMoved: root.player.volume = value

                    background: Rectangle {
                        x: volumeSlider.leftPadding
                        y: volumeSlider.topPadding + volumeSlider.availableHeight / 2 - height / 2
                        width: volumeSlider.availableWidth
                        height: 4
                        radius: 2
                        color: "#444444"

                        Rectangle {
                            width: volumeSlider.visualPosition * parent.width
                            height: parent.height
                            radius: parent.radius
                            color: "#ffffff"
                        }
                    }

                    handle: Rectangle {
                        x: volumeSlider.leftPadding + volumeSlider.visualPosition * (volumeSlider.availableWidth - width)
                        y: volumeSlider.topPadding + volumeSlider.availableHeight / 2 - height / 2
                        implicitWidth: 12
                        implicitHeight: 12
                        radius: 6
                        color: volumeSlider.enabled ? "#ffffff" : "#777777"
                    }
                }

                Text {
                    text: `${Math.round((root.player?.volume ?? 0) * 100)}%`
                    color: "#aaaaaa"
                    font.family: "Monocraft"
                    font.pixelSize: 10
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                MusicButton {
                    label: root.player?.shuffle ? "Random on" : "Random off"
                    enabled: root.player?.shuffleSupported === true
                    active: root.player?.shuffle === true
                    onClicked: root.player.shuffle = !root.player.shuffle
                }

                MusicButton {
                    label: root.loopLabel()
                    enabled: root.player?.loopSupported === true
                    active: root.player?.loopState !== MprisLoopState.None
                    onClicked: root.cycleLoopState()
                }

                Item {
                    Layout.fillWidth: true
                }

                MusicButton {
                    label: "Open library"
                    onClicked: {
                        Quickshell.execDetached(["open-music-library"]);
                        root.dismissRequested();
                    }
                }
            }
        }
    }

    component MusicButton: Rectangle {
        id: button

        required property string label
        property bool active: false
        property bool primary: false

        signal clicked

        implicitWidth: buttonLabel.implicitWidth + 18
        implicitHeight: 30
        radius: 8
        color: active || primary ? "#ffffff" : "#000000"
        border.color: "#ffffff"
        border.width: 1
        opacity: enabled ? 1 : 0.4

        Text {
            id: buttonLabel

            anchors.centerIn: parent
            text: button.label
            color: button.active || button.primary ? "#000000" : "#ffffff"
            font.family: "Monocraft"
            font.pixelSize: 11
            font.weight: Font.Normal
        }

        MouseArea {
            anchors.fill: parent
            enabled: button.enabled
            cursorShape: Qt.PointingHandCursor
            onClicked: button.clicked()
        }
    }
}
