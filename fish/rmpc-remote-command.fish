#!/usr/bin/env fish

string join ' ' -- (string escape --style=script -- rmpc $argv)
