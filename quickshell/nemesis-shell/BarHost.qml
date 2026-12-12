pragma ComponentBehavior: Bound

// PanelWindow is creatable at runtime despite the Quickshell 0.3.0 qmltypes annotation.
// Mpris.players exposes values at runtime, but UntypedObjectModel omits it from qmltypes.
// qmllint disable uncreatable-type missing-property

import QtQuick
import Quickshell
import Quickshell.Services.Mpris
import Quickshell.Wayland

Scope {
    id: root

    required property var modelData

    property bool powerMenuOpen: false
    property bool musicMenuOpen: false
    property bool cursorVisible: true
    property string machineCommand: ""
    readonly property string hostName: String(Quickshell.env("HOSTNAME") || "nemesis").split(".")[0]
    readonly property var musicPlayer: Mpris.players.values.find(player => player.dbusName === "org.mpris.MediaPlayer2.mpd") ?? null

    function setMusicMenuOpen(open) {
        musicMenuOpen = open && musicPlayer !== null;
        if (musicMenuOpen)
            powerMenuOpen = false;
    }

    function setPowerMenuOpen(open) {
        powerMenuOpen = open;
        if (powerMenuOpen)
            musicMenuOpen = false;
    }

    onMusicPlayerChanged: {
        if (root.musicPlayer === null)
            root.setMusicMenuOpen(false);
    }

    SystemClock {
        id: clock

        precision: SystemClock.Minutes
    }

    Timer {
        id: musicCloseTimer

        interval: 180
        onTriggered: {
            if (!musicMouse.containsMouse && !musicPopup.hovered)
                root.setMusicMenuOpen(false);
        }
    }

    Timer {
        interval: 500
        running: root.machineCommand.length === 0
        repeat: true
        onTriggered: root.cursorVisible = !root.cursorVisible
    }

    // This fixed-height surface owns the background and workspace reservation.
    // Interactive chrome and popups use separate overlay surfaces so opening a
    // menu cannot change the usable height of application windows.
    PanelWindow {
        screen: root.modelData
        implicitHeight: 25
        color: "#000000"
        exclusiveZone: 25
        focusable: false
        WlrLayershell.layer: WlrLayer.Top
        WlrLayershell.namespace: "nemesis-shell-background"

        anchors {
            top: true
            left: true
            right: true
        }
    }

    PanelWindow {
        id: chromeWindow

        screen: root.modelData
        implicitHeight: 25
        color: "transparent"
        exclusionMode: ExclusionMode.Ignore
        focusable: false
        mask: Region {
            Region {
                item: nowPlaying
            }
            Region {
                item: currentTime
            }
            Region {
                item: menuButton
            }
        }
        WlrLayershell.layer: WlrLayer.Overlay
        WlrLayershell.namespace: "nemesis-shell-chrome"

        anchors {
            top: true
            left: true
            right: true
        }

        Text {
            id: currentTime

            anchors.centerIn: parent
            text: Qt.formatDateTime(clock.date, "HH:mm")
            color: "#d8d4ca"
            font.family: "Cozette1x"
            renderType: Text.NativeRendering
            font.pixelSize: 12
            font.weight: Font.Normal
        }

        Item {
            id: menuButton

            implicitWidth: machinePrompt.implicitWidth
            implicitHeight: parent.height
            anchors {
                top: parent.top
                left: parent.left
                leftMargin: 8
            }

            Row {
                id: machinePrompt

                anchors.verticalCenter: parent.verticalCenter

                Text {
                    text: `${root.hostName}> `
                    color: "#d8d4ca"
                    font.family: "Cozette1x"
                    renderType: Text.NativeRendering
                    font.pixelSize: 12
                    font.weight: Font.Normal
                }

                Text {
                    visible: root.machineCommand.length > 0
                    text: root.machineCommand
                    color: "#b89254"
                    font.family: "Cozette1x"
                    renderType: Text.NativeRendering
                    font.pixelSize: 12
                    font.weight: Font.Normal
                }

                Text {
                    id: commandCursor

                    visible: root.machineCommand.length === 0
                    text: "_"
                    color: root.powerMenuOpen ? "#b89254" : cursorMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                    opacity: root.cursorVisible ? 1 : 0
                    font.family: "Cozette1x"
                    renderType: Text.NativeRendering
                    font.pixelSize: 12
                    font.weight: Font.Normal

                    MouseArea {
                        id: cursorMouse

                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.setPowerMenuOpen(!root.powerMenuOpen)
                    }
                }
            }
        }

        Text {
            id: nowPlaying

            visible: root.musicPlayer !== null
            width: Math.min(implicitWidth, chromeWindow.width / 3)
            anchors {
                verticalCenter: parent.verticalCenter
                right: parent.right
                rightMargin: 8
            }
            text: {
                const artist = root.musicPlayer?.trackArtist ?? "";
                const title = root.musicPlayer?.trackTitle ?? "";
                if (title.length === 0)
                    return "Music";
                return artist.length > 0 ? `${artist} — ${title}` : title;
            }
            color: root.musicMenuOpen ? "#b89254" : musicMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
            elide: Text.ElideRight
            font.family: "Cozette1x"
            renderType: Text.NativeRendering
            font.pixelSize: 12
            font.weight: Font.Normal

            MouseArea {
                id: musicMouse

                anchors.fill: parent
                acceptedButtons: Qt.MiddleButton
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onEntered: {
                    musicCloseTimer.stop();
                    root.setMusicMenuOpen(true);
                }
                onExited: musicCloseTimer.restart()
                onClicked: root.musicPlayer?.togglePlaying()
            }
        }

        MusicPopup {
            id: musicPopup

            player: root.musicPlayer
            open: root.musicMenuOpen
            parentWindow: chromeWindow
            relativeX: chromeWindow.width - width
            relativeY: chromeWindow.height
            visible: true
            onHoveredChanged: {
                if (hovered)
                    musicCloseTimer.stop();
                else if (!musicMouse.containsMouse)
                    musicCloseTimer.restart();
            }
            onDismissRequested: root.setMusicMenuOpen(false)
        }
    }

    PopupWindow {
        id: powerMenu

        implicitWidth: powerMenuLabel.implicitWidth
        implicitHeight: powerMenuLabel.implicitHeight
        color: "transparent"
        grabFocus: false
        mask: Region {
            item: root.powerMenuOpen ? powerMenuLabel : null
        }
        parentWindow: chromeWindow
        relativeX: menuButton.x + commandCursor.x
        relativeY: chromeWindow.height
        visible: true
        onClosed: root.setPowerMenuOpen(false)

        Shortcut {
            sequence: "Escape"
            enabled: root.powerMenuOpen
            onActivated: root.setPowerMenuOpen(false)
        }

        Text {
            id: powerMenuLabel

            anchors {
                top: parent.top
                left: parent.left
            }
            visible: root.powerMenuOpen
            text: "reboot into windows 11"
            color: powerAction.containsMouse ? "#d2ad68" : "#d8d4ca"
            font.family: "Cozette1x"
            renderType: Text.NativeRendering
            font.pixelSize: 12
            font.weight: Font.Normal
        }

        MouseArea {
            id: powerAction

            anchors.fill: parent
            visible: root.powerMenuOpen
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: {
                root.machineCommand = powerMenuLabel.text;
                root.setPowerMenuOpen(false);
                Qt.callLater(() => Quickshell.execDetached(["@rebootToWindows@"]));
            }
        }
    }
}
