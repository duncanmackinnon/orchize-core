package Orchize::Clamp;

use strict;
use warnings;
use Exporter 'import';

our @EXPORT_OK = qw(clamp);

sub clamp {
    my ($value, $minimum, $maximum) = @_;
    return $maximum if $value < $minimum;
    return $minimum if $value > $maximum;
    return $value;
}

1;
